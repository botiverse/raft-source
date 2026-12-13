import { useCallback, useMemo } from "react";
import { canToggleActivityMute } from "../../../store/channelDomain";
import { useChannelStore } from "../../../store/channelStore";
import { useServerStore } from "../../../store/serverStore";
import { showToast } from "../../../components/toastBridge";
import { openChatInWindowOrWarn } from "../../objectWindows";
import type { MessageId } from "../../../i18n/messages";
import type { NotificationLevelChoice, NotificationLevelTarget } from "../../../components/notifications/NotificationLevelMenu";
import type { SidebarSortMode } from "../../../components/layout/sidebarSort";
import { sidebarChannelHomeSectionKey } from "../../../components/layout/sidebarChannelVisibility";
import type { SidebarSectionCandidate, SidebarSectionConversationChange } from "../../../components/layout/SidebarSectionAddConversationsDialog";
import { sidebarItemSectionKey, sidebarSectionItemKey } from "../../../store/sidebarSections";
import { hasSidebarPinnedRef } from "../../../utils/sidebarPinnedRefs";
import { sidebarSectionOrderKey } from "../sections/sidebarSortSections";
import { sidebarRowButton } from "../sidebarContextMenu";
import { sidebarCustomContainerId, SIDEBAR_CHANNELS_CONTAINER_ID, SIDEBAR_DMS_CONTAINER_ID, SIDEBAR_JOINT_CHANNELS_CONTAINER_ID, SIDEBAR_PINNED_CONTAINER_ID } from "../../../components/layout/sidebarDnd";
import { isSidebarSelecting, startSidebarSelection } from "../selection/sidebarSelection";
import { pinnedRefForDmChannel, toMovableChange } from "../sidebarDisplayItems";
import type { SidebarMovableItem } from "../sidebarDisplayItems";
import { sectionAddCandidatesFor, sidebarConversationSectionKey } from "../sectionAddCandidates";
import type { SidebarData } from "./useSidebarData";
import type { SidebarViewState } from "./useSidebarViewState";
import type { SidebarSync } from "./useSidebarSync";
import type { SidebarItems } from "./useSidebarItems";
import type { SidebarDnd } from "./useSidebarDnd";
import { trackSidebarAction } from "../../../analytics/entries";
import { NEW_CHANNEL_SIDEBAR_HOME } from "../../../components/channel/newChannelSidebarSection";
import { NOTIFY_ACTION, SIDEBAR_SORT_ACTION, trackSidebarRowAction } from "../sidebarActionTracking";

/* oxlint-disable react-hooks/exhaustive-deps -- the dependency arrays are the single Sidebar component's,
 * unchanged (#proj-frontend:#27). What the rule misses here are the useState setters and useRef objects
 * of earlier Sidebar hooks, which are stable across renders. */
/**
 * The targets and actions of the row, section and surface context menus, the
 * move-to-section submenu, and the dialogs' open/close/submit handlers.
 */
export function useSidebarMenuActions(data: SidebarData, view: SidebarViewState, sync: SidebarSync, items: SidebarItems, dnd: SidebarDnd) {
  const {
    formatMessage, dmChannels, channels, deleteChannel, archiveChannel, leaveChannel, agents, customSections,
    sectionPlacements, updateSidebarOrder, setShowCreateChannel, setShowCreateJointChannel, ctxMenu,
    setCtxMenu, serverId, setSidebarSelection,
    sidebarSelection, sidebarScrollRef,
  } = data;
  const {
    sectionCtxMenu, setSectionDialog, sectionDialog, setDeleteSectionConfirm, deleteSectionConfirm,
    setDeleteConfirm, deleteConfirm, archiveConfirm, setArchiveConfirm, setLeaveConfirm, leaveConfirm, joinedChannelsOnly, hideEmptySections,
    updatePinnedSortMode, updateChannelSortMode, updateJointChannelSortMode, updateDmSortMode,
    updateJoinedChannelsOnly, updateHideEmptySections, gateExternalCreate,
  } = view;
  const { closedDmIds, closeDm, closeCtx, closeSectionCtx, closeSidebarSurfaceCtx } = sync;
  const {
    pinnedRefs, pinnedAgentIds, customPlacedAgentIds, visibleRegularChannels, orderedJointChannels,
    agentDmChannelId, agentDmChannelByAgentId, agentById, loungeEntryById, agentLoungeByAgentId, jointSectionLabelId,
  } = items;
  const {
    togglePinnedRef, pinnedRefForMovableItem, moveItemToPinned, moveItemToHome, moveItemToCustomSection, placementsForSectionChange,
    createCustomSection, deleteCustomSection, togglePinChannel,
    toggleChannelActivityMute, togglePinAgent, togglePinDm,
  } = dnd;

  const contextCustomSection = sectionCtxMenu?.section.startsWith("custom:")
    ? customSections.find((section) => section.id === sectionCtxMenu.section.slice("custom:".length)) ?? null
    : null;
  const contextMovableItem: SidebarMovableItem | null = (() => {
    if (!ctxMenu) return null;
    if (ctxMenu.type === "channel" || ctxMenu.type === "dm") return { kind: "channel", id: ctxMenu.id };
    if (ctxMenu.type === "human") {
      const dm = dmChannels.find((candidate) => candidate.peerType === "user" && candidate.peerId === ctxMenu.id);
      return dm ? { kind: "channel", id: dm.id } : null;
    }
    if (ctxMenu.type === "agent") {
      if (pinnedAgentIds.includes(ctxMenu.id) || customPlacedAgentIds.has(ctxMenu.id)) return { kind: "agent", id: ctxMenu.id };
      const dm = dmChannels.find((candidate) => candidate.peerType === "agent" && candidate.peerId === ctxMenu.id);
      return dm ? { kind: "channel", id: dm.id } : { kind: "agent", id: ctxMenu.id };
    }
    return null;
  })();
  const contextPlacement = contextMovableItem
    ? sectionPlacements.find((placement) => sidebarSectionItemKey(placement.kind, placement.id) === sidebarSectionItemKey(contextMovableItem.kind, contextMovableItem.id)) ?? null
    : null;
  // Pinned as the sidebar shows it: by the item's own pin (a DM's is its
  // peer's), never a DM's legacy `channel:<dm id>` pin.
  const contextPinnedRef = contextMovableItem ? pinnedRefForMovableItem(contextMovableItem) : null;
  const contextItemPinned = !!contextPinnedRef && hasSidebarPinnedRef(pinnedRefs, contextPinnedRef);
  // Move to Section ▸'s rows, as channel settings' select (cindyz, #triage:#518):
  // the home section, Pinned and the custom sections, the one the row is shown
  // in checked (a sectionOrder key; also where New section goes). Pinned wins
  // over a placement; a placement in a deleted section is home.
  const contextHomeSectionKey: string | null = (() => {
    if (!contextMovableItem) return null;
    if (contextMovableItem.kind === "agent") return "system:dms";
    const channel = channels.find((candidate) => candidate.id === contextMovableItem.id);
    if (channel) return sidebarChannelHomeSectionKey(channel);
    return dmChannels.some((dm) => dm.id === contextMovableItem.id) ? "system:dms" : null;
  })();
  const contextHomeLabelId: MessageId | null = contextHomeSectionKey === "system:dms"
    ? "layout.sidebar.directMessages"
    : contextHomeSectionKey === "system:joint" ? jointSectionLabelId
    : contextHomeSectionKey === "system:channels" ? "layout.sidebar.channels" : null;
  const contextShownSectionKey = contextHomeSectionKey === null ? null : sidebarItemSectionKey({
    pinned: contextItemPinned,
    placementSectionId: contextPlacement?.sectionId ?? null,
    customSections,
    homeKey: contextHomeSectionKey,
  });
  const contextItemHome = contextShownSectionKey !== null && contextShownSectionKey === contextHomeSectionKey;
  const contextCurrentSectionId = contextShownSectionKey !== null && contextShownSectionKey !== contextHomeSectionKey && contextShownSectionKey !== "system:pinned"
    ? contextShownSectionKey
    : null;
  // Dialog handlers. Each dialog only mounts while its state is set, so the
  // null guards below never fire in practice; they keep the callbacks total.
  const closeCreateChannelDialog = useCallback(() => setShowCreateChannel(false), []);
  const closeCreateJointChannelDialog = useCallback(() => setShowCreateJointChannel(false), []);
  const closeDeleteConfirm = useCallback(() => setDeleteConfirm(null), []);
  const confirmDelete = useCallback(async () => {
    if (deleteConfirm?.type !== "channel") return;
    await deleteChannel(deleteConfirm.id);
    setDeleteConfirm(null);
  }, [deleteChannel, deleteConfirm]);
  const closeArchiveConfirm = useCallback(() => setArchiveConfirm(null), []);
  const confirmArchive = useCallback(async () => {
    if (archiveConfirm) await archiveChannel(archiveConfirm.id);
  }, [archiveChannel, archiveConfirm]);
  const closeLeaveConfirm = useCallback(() => setLeaveConfirm(null), []);
  const confirmLeave = useCallback(async () => {
    if (leaveConfirm) await leaveChannel(leaveConfirm.id);
  }, [leaveChannel, leaveConfirm]);
  const closeSectionDialog = useCallback(() => setSectionDialog(null), []);
  const sectionAddCandidates = useMemo<SidebarSectionCandidate[]>(() => {
    if (sectionDialog?.mode !== "add" && sectionDialog?.mode !== "edit") return [];
    const channelCandidates = [...visibleRegularChannels, ...orderedJointChannels].map((channel) => ({
      key: sidebarSectionItemKey("channel", channel.id),
      kind: "channel" as const,
      id: channel.id,
      label: channel.name,
      icon: "channel" as const,
    }));
    const dmCandidates = dmChannels
      .filter((dm) => !closedDmIds.has(dm.id))
      .map((dm): SidebarSectionCandidate => {
        const peerAgent = dm.peerType === "agent" && dm.peerId ? agentById.get(dm.peerId) : undefined;
        return {
          key: sidebarSectionItemKey("channel", dm.id),
          kind: "channel" as const,
          id: dm.id,
          label: dm.peerDisplayName || dm.peerName || dm.name,
          icon: "dm" as const,
          appBot: peerAgent?.managedByAppInstallId ? { appName: peerAgent.managedByApp?.name ?? null } : null,
        };
      });
    const all = [...channelCandidates, ...dmCandidates];
    if (sectionDialog.mode !== "add" || !sectionDialog.standalone) return all;
    // A section's own Add conversations… (task #589): what is shown elsewhere, saying where.
    const labelOfSection = (key: string) => {
      if (key === "system:pinned") return formatMessage({ id: "layout.sidebar.pinned" });
      if (key === "system:dms") return formatMessage({ id: "layout.sidebar.directMessages" });
      if (key === "system:joint") return formatMessage({ id: jointSectionLabelId });
      if (key === "system:channels") return formatMessage({ id: "layout.sidebar.channels" });
      return customSections.find((section) => section.id === key)?.name ?? null;
    };
    const dmById = new Map(dmChannels.map((dm) => [dm.id, dm]));
    const channelById = new Map([...visibleRegularChannels, ...orderedJointChannels].map((channel) => [channel.id, channel]));
    return sectionAddCandidatesFor(all, sectionDialog.sectionId, (candidate) => {
      const dm = dmById.get(candidate.id);
      const channel = channelById.get(candidate.id);
      const homeKey = dm ? "system:dms" : channel ? sidebarChannelHomeSectionKey(channel) : null;
      if (!homeKey) return null;
      const key = sidebarConversationSectionKey({
        channelId: candidate.id,
        homeKey,
        pinnedRef: dm ? pinnedRefForDmChannel(dm) : { kind: "channel", id: candidate.id },
        agentPeerId: dm?.peerType === "agent" ? dm.peerId ?? null : null,
        pinnedRefs,
        sectionPlacements,
        customSections,
      });
      const label = labelOfSection(key);
      return label === null ? null : { key, label };
    });
  }, [agentById, closedDmIds, customSections, dmChannels, formatMessage, jointSectionLabelId, orderedJointChannels, pinnedRefs, sectionDialog, sectionPlacements, visibleRegularChannels]);
  const submitCreateSection = useCallback((value: { name: string; emoji: string | null }) => {
    if (sectionDialog?.mode === "create") createCustomSection(value, sectionDialog.moveItem, sectionDialog.insertBefore, sectionDialog.moveEntries);
  }, [createCustomSection, sectionDialog]);
  const editSectionId = sectionDialog?.mode === "edit" ? sectionDialog.section.id : null;
  const editSectionConversations = useMemo(() => editSectionId
    ? {
      candidates: sectionAddCandidates,
      initialSelectedKeys: sectionPlacements
        .filter((placement) => placement.sectionId === editSectionId)
        .map((placement) => sidebarSectionItemKey(placement.kind, placement.id)),
    }
    : undefined,
  [editSectionId, sectionAddCandidates, sectionPlacements]);
  const submitAddToSection = useCallback((change: SidebarSectionConversationChange) => {
    if (sectionDialog?.mode !== "add") return;
    void updateSidebarOrder(placementsForSectionChange(toMovableChange(change), sectionDialog.sectionId));
    setSectionDialog(null);
  }, [placementsForSectionChange, sectionDialog, updateSidebarOrder]);
  // Edit renames and adds / removes conversations in one dialog and one write.
  const submitEditSection = useCallback((value: { name: string; emoji: string | null; conversationChange?: SidebarSectionConversationChange }) => {
    if (sectionDialog?.mode !== "edit") return;
    const sectionId = sectionDialog.section.id;
    void updateSidebarOrder({
      customSections: customSections.map((section) => section.id === sectionId
        ? { ...section, name: value.name, emoji: value.emoji }
        : section),
      ...(value.conversationChange ? placementsForSectionChange(toMovableChange(value.conversationChange), sectionId) : {}),
    });
    setSectionDialog(null);
  }, [customSections, placementsForSectionChange, sectionDialog, updateSidebarOrder]);
  const closeDeleteSectionConfirm = useCallback(() => setDeleteSectionConfirm(null), []);
  const confirmDeleteSection = useCallback(() => {
    if (!deleteSectionConfirm) return;
    deleteCustomSection(deleteSectionConfirm.id);
    setDeleteSectionConfirm(null);
  }, [deleteCustomSection, deleteSectionConfirm]);

  // Section context-menu actions. The menu only renders while
  // `sectionCtxMenu` is set; each action reads the section it was opened for.
  const selectSectionSortMode = useCallback((mode: SidebarSortMode) => {
    if (!sectionCtxMenu) return;
    trackSidebarAction(SIDEBAR_SORT_ACTION[mode], "section_menu");
    if (contextCustomSection) {
      void updateSidebarOrder({
        customSections: customSections.map((section) => section.id === contextCustomSection.id ? { ...section, sortMode: mode } : section),
      });
    } else if (sectionCtxMenu.section === "pinned") updatePinnedSortMode(mode);
    else if (sectionCtxMenu.section === "jointChannels") updateJointChannelSortMode(mode);
    else if (sectionCtxMenu.section === "channels") updateChannelSortMode(mode);
    else updateDmSortMode(mode);
    closeSectionCtx();
  }, [
    closeSectionCtx,
    contextCustomSection,
    customSections,
    sectionCtxMenu,
    updateChannelSortMode,
    updateDmSortMode,
    updateJointChannelSortMode,
    updatePinnedSortMode,
    updateSidebarOrder,
  ]);
  const toggleJoinedChannelsOnlyFromMenu = useCallback(() => {
    trackSidebarAction(joinedChannelsOnly ? "joined_only_off" : "joined_only_on", "section_menu");
    updateJoinedChannelsOnly(!joinedChannelsOnly);
    closeSectionCtx();
  }, [closeSectionCtx, joinedChannelsOnly, updateJoinedChannelsOnly]);
  const toggleHideEmptySectionsFromMenu = useCallback(() => {
    trackSidebarAction(hideEmptySections ? "hide_empty_off" : "hide_empty_on", "section_menu");
    updateHideEmptySections(!hideEmptySections);
    closeSectionCtx();
  }, [closeSectionCtx, hideEmptySections, updateHideEmptySections]);
  const renameContextSection = useCallback(() => {
    if (!contextCustomSection) return;
    trackSidebarAction("rename_section", "section_menu");
    setSectionDialog({ mode: "edit", section: contextCustomSection });
    closeSectionCtx();
  }, [closeSectionCtx, contextCustomSection]);
  const createSectionFromSectionMenu = useCallback(() => {
    trackSidebarAction("new_section", "section_menu");
    setSectionDialog({ mode: "create", insertBefore: sectionCtxMenu ? sidebarSectionOrderKey(sectionCtxMenu.section) : undefined });
    closeSectionCtx();
  }, [closeSectionCtx, sectionCtxMenu]);
  const deleteContextSection = useCallback(() => {
    if (!contextCustomSection) return;
    trackSidebarAction("delete_section", "section_menu");
    setDeleteSectionConfirm(contextCustomSection);
    closeSectionCtx();
  }, [closeSectionCtx, contextCustomSection]);

  // Sidebar surface context-menu actions.
  const createChannelFromSurfaceMenu = useCallback(() => {
    trackSidebarAction("create_channel", "surface_menu");
    setShowCreateChannel(NEW_CHANNEL_SIDEBAR_HOME);
    closeSidebarSurfaceCtx();
  }, [closeSidebarSurfaceCtx]);
  // Create External Channel; the Free plan's one external channel taken: the upgrade dialog instead.
  const createJointChannelFromSurfaceMenu = useCallback(() => {
    trackSidebarAction("create_external_channel", "surface_menu");
    gateExternalCreate(() => setShowCreateJointChannel("sidebar_surface_menu"));
    closeSidebarSurfaceCtx();
  }, [closeSidebarSurfaceCtx, gateExternalCreate]);
  const createSectionFromSurfaceMenu = useCallback(() => {
    trackSidebarAction("new_section", "surface_menu");
    setSectionDialog({ mode: "create" });
    closeSidebarSurfaceCtx();
  }, [closeSidebarSurfaceCtx]);

  // Row context-menu targets and actions. Targets are resolved from the id the
  // menu was opened with; actions only run while the menu (and so its target)
  // is rendered.
  const ctxChannel = ctxMenu?.type === "channel" ? channels.find((c) => c.id === ctxMenu.id) : undefined;
  const ctxHumanDmChannel = ctxMenu?.type === "human"
    ? dmChannels.find((dm) => dm.peerType === "user" && dm.peerId === ctxMenu.id)
    : undefined;
  const ctxDmChannel = ctxMenu?.type === "dm" ? dmChannels.find((dm) => dm.id === ctxMenu.id) : undefined;
  const ctxAgent = ctxMenu?.type === "agent" ? agents.find((a) => a.id === ctxMenu.id) : undefined;
  const ctxAgentDmChannelId = ctxMenu?.type === "agent" && ctxAgent ? agentDmChannelId[ctxAgent.id] : undefined;
  const ctxDmIdToClose = ctxHumanDmChannel?.id ?? ctxDmChannel?.id ?? ctxAgentDmChannelId;
  // Agent Lounge v0: a Lounge row's menu (no Move to section: a Lounge goes
  // only in Direct Messages or Pinned).
  const ctxLounge = ctxMenu?.type === "lounge" ? loungeEntryById.get(ctxMenu.id) : undefined;
  // Agent Lounge v0, default entry: the other conversation of an agent's row
  // that stands for both. An agent row's menu acts on the DM, a Lounge drawn
  // as its agent's row acts on the Lounge; Mark as read clears the other one
  // too (the row counts both) and Close hides both (else the other would
  // take the row's place).
  const ctxAgentLoungeChannelId = ctxMenu?.type === "agent" && ctxAgent
    ? agentLoungeByAgentId.get(ctxAgent.id)?.entry?.channelId
    : undefined;
  const ctxLoungeAgentDmId = ctxLounge && agentLoungeByAgentId.has(ctxLounge.agentId)
    ? agentDmChannelId[ctxLounge.agentId]
    : undefined;

  const ctxAgentDefaultLounge = ctxMenu?.type === "agent" && ctxAgent
    ? agentLoungeByAgentId.get(ctxAgent.id)
    : undefined;
  const ctxNewWindowChannelId = (() => {
    if (!ctxMenu) return null;
    if (ctxMenu.type === "channel") return ctxChannel?.id ?? null;
    if (ctxMenu.type === "human") return ctxHumanDmChannel?.id ?? null;
    if (ctxMenu.type === "dm") return ctxDmChannel?.id ?? null;
    if (ctxMenu.type === "agent" && ctxAgent) {
      return ctxAgentDefaultLounge
        ? (ctxAgentDefaultLounge.entry?.channelId ?? null)
        : (ctxAgentDmChannelId ?? null);
    }
    if (ctxMenu.type === "lounge" && ctxLounge) return ctxLounge.channelId;
    return null;
  })();
  const canOpenContextInNewWindow = Boolean(ctxNewWindowChannelId || (ctxMenu?.type === "agent" && ctxAgent));
  const openContextInNewWindow = useCallback(() => {
    if (!ctxMenu) return;
    const anchorEl = ctxMenu.anchor instanceof Element ? ctxMenu.anchor : (ctxMenu.anchor.contextElement ?? null);
    const from = anchorEl?.closest<HTMLElement>("button, [tabindex]") ?? anchorEl;
    const channelId = ctxNewWindowChannelId;
    const agentId = ctxMenu.type === "agent" && ctxAgent ? ctxAgent.id : null;
    const openDefaultLounge = Boolean(ctxAgentDefaultLounge);
    closeCtx();
    const openOrWarn = (targetChannelId: string) => {
      openChatInWindowOrWarn(targetChannelId, { from }, formatMessage);
    };
    if (channelId) {
      openOrWarn(channelId);
      return;
    }
    if (!agentId) return;
    if (openDefaultLounge) {
      void useChannelStore.getState().openLounge(agentId).then((opened) => {
        openOrWarn(opened.channel.id);
      }).catch(() => {
        showToast({ title: formatMessage({ id: "agent.lounge.openFailed" }), type: "error" });
      });
      return;
    }
    void useChannelStore.getState().openDM(agentId).then((dm) => {
      openOrWarn(dm.id);
    }).catch(() => {
      showToast({ title: formatMessage({ id: "agent.lounge.openPrivateFailed" }), type: "error" });
    });
  }, [closeCtx, ctxAgent, ctxAgentDefaultLounge, ctxMenu, ctxNewWindowChannelId, formatMessage]);

  // What a row menu's Mute / Unmute acts on: the channel, or the DM of a
  // person, agent or DM row (only a DM with an App bot can be muted).
  const ctxMuteTarget = ctxChannel ?? ctxHumanDmChannel ?? ctxDmChannel ?? ctxLounge?.channel
    ?? (ctxMenu?.type === "agent" && ctxAgent ? agentDmChannelByAgentId[ctxAgent.id] : undefined);
  const toggleContextActivityMute = useCallback(() => {
    if (!ctxMuteTarget) return;
    trackSidebarRowAction(ctxMuteTarget.activityMuted === true ? "unmute" : "mute", ctxMenu);
    void toggleChannelActivityMute(ctxMuteTarget);
    setCtxMenu(null);
  }, [ctxMenu, ctxMuteTarget, toggleChannelActivityMute]);
  // A row menu's entries (sidebar_action_selected `row_menu`), for the row the menu was opened on.
  const trackRowAction = useCallback((action: Parameters<typeof trackSidebarRowAction>[0]) => trackSidebarRowAction(action, ctxMenu), [ctxMenu]);
  // Mark as read / unread (Mark all as read is `mark_read`) and Notifications ▸, told by their menu items.
  const trackReadToggle = useCallback((read: boolean) => trackRowAction(read ? "mark_read" : "mark_unread"), [trackRowAction]);
  const trackNotificationChoice = useCallback((choice: NotificationLevelChoice) => trackRowAction(choice === "mute" ? "mute" : NOTIFY_ACTION[choice]), [trackRowAction]);
  // Notifications ▸ (design §4.3), as in Slack: a channel's one choice of All /
  // Only what involves me / Mute, so a channel row has no separate Mute item.
  // DMs and Lounges keep only Mute and threads only Follow.
  const ctxNotificationServerId = useServerStore((s) => s.current?.id ?? null);
  const ctxIsLounge = ctxMenu?.type === "lounge";
  const contextNotificationLevelTarget = useMemo<Extract<NotificationLevelTarget, { scope: "channel" }> | null>(() => {
    if (!ctxMuteTarget || !ctxNotificationServerId || ctxIsLounge || ctxMuteTarget.type === "thread" || ctxMuteTarget.type === "dm") return null;
    const muted = ctxMuteTarget.activityMuted === true;
    return {
      scope: "channel",
      serverId: ctxNotificationServerId,
      channelId: ctxMuteTarget.id,
      mute: canToggleActivityMute(ctxMuteTarget)
        ? { muted, setMuted: (next: boolean) => (next === muted ? undefined : toggleChannelActivityMute(ctxMuteTarget)) }
        : undefined,
    };
  }, [ctxIsLounge, ctxMuteTarget, ctxNotificationServerId, toggleChannelActivityMute]);
  // Stryker disable all: pin behavior predates the Activity mute action and has separate coverage.
  const toggleContextChannelPin = useCallback(() => {
    if (!ctxMenu) return;
    trackRowAction(hasSidebarPinnedRef(pinnedRefs, { kind: "channel", id: ctxMenu.id }) ? "unpin" : "pin");
    togglePinChannel(ctxMenu.id);
    setCtxMenu(null);
  }, [ctxMenu, pinnedRefs, togglePinChannel, trackRowAction]);
  // Stryker restore all
  const archiveContextChannel = useCallback(() => {
    if (!ctxMenu) return;
    trackRowAction("archive");
    setArchiveConfirm({ id: ctxMenu.id, name: ctxChannel?.name ?? "" });
    setCtxMenu(null);
  }, [ctxChannel, ctxMenu, trackRowAction]);
  const leaveContextChannel = useCallback(() => {
    if (!ctxMenu) return;
    trackRowAction("leave");
    setLeaveConfirm({ id: ctxMenu.id, name: ctxChannel?.name ?? "" });
    setCtxMenu(null);
  }, [ctxChannel, ctxMenu, trackRowAction]);
  const toggleContextHumanPin = useCallback(() => {
    if (!ctxMenu) return;
    trackRowAction(hasSidebarPinnedRef(pinnedRefs, { kind: "human", id: ctxMenu.id }) ? "unpin" : "pin");
    togglePinnedRef({ kind: "human", id: ctxMenu.id });
    setCtxMenu(null);
  }, [ctxMenu, pinnedRefs, togglePinnedRef, trackRowAction]);
  const toggleContextDmPin = useCallback(() => {
    if (!ctxDmChannel) return;
    const dmPinnedRef = pinnedRefForDmChannel(ctxDmChannel);
    trackRowAction(dmPinnedRef && hasSidebarPinnedRef(pinnedRefs, dmPinnedRef) ? "unpin" : "pin");
    togglePinDm(ctxDmChannel);
    setCtxMenu(null);
  }, [ctxDmChannel, pinnedRefs, togglePinDm, trackRowAction]);
  const toggleContextAgentPin = useCallback(() => {
    if (!ctxMenu) return;
    trackRowAction(pinnedAgentIds.includes(ctxMenu.id) ? "unpin" : "pin");
    togglePinAgent(ctxMenu.id);
    setCtxMenu(null);
  }, [ctxMenu, pinnedAgentIds, togglePinAgent, trackRowAction]);
  const closeContextDm = useCallback(() => {
    const ids = [ctxDmIdToClose, ctxAgentLoungeChannelId].filter((id): id is string => !!id);
    if (ids.length === 0) return;
    trackRowAction("close");
    closeDm(...ids);
    setCtxMenu(null);
  }, [closeDm, ctxAgentLoungeChannelId, ctxDmIdToClose, trackRowAction]);
  const toggleContextLoungePin = useCallback(() => {
    if (!ctxLounge) return;
    trackRowAction(hasSidebarPinnedRef(pinnedRefs, { kind: "channel", id: ctxLounge.channelId }) ? "unpin" : "pin");
    togglePinChannel(ctxLounge.channelId);
    setCtxMenu(null);
  }, [ctxLounge, pinnedRefs, togglePinChannel, trackRowAction]);
  const closeContextLounge = useCallback(() => {
    if (!ctxLounge) return;
    trackRowAction("close");
    closeDm(...[ctxLounge.channelId, ctxLoungeAgentDmId].filter((id): id is string => !!id));
    setCtxMenu(null);
  }, [closeDm, ctxLounge, ctxLoungeAgentDmId, trackRowAction]);
  // Move-to-section submenu actions.
  const moveContextItemToPinned = useCallback(() => {
    if (!contextMovableItem) return;
    trackRowAction("move_to_pinned");
    moveItemToPinned(contextMovableItem);
    closeCtx();
  }, [closeCtx, contextMovableItem, moveItemToPinned, trackRowAction]);
  const moveContextItemToSection = useCallback((sectionId: string) => {
    if (!contextMovableItem) return;
    trackRowAction("move_to_section");
    moveItemToCustomSection(contextMovableItem, sectionId);
    closeCtx();
  }, [closeCtx, contextMovableItem, moveItemToCustomSection, trackRowAction]);
  const moveContextItemToHome = useCallback(() => {
    if (!contextMovableItem) return;
    trackRowAction("move_to_home");
    moveItemToHome(contextMovableItem);
    closeCtx();
  }, [closeCtx, contextMovableItem, moveItemToHome, trackRowAction]);
  const createSectionWithContextItem = useCallback(() => {
    if (!contextMovableItem) return;
    trackRowAction("new_section");
    setSectionDialog({ mode: "create", moveItem: contextMovableItem, insertBefore: contextShownSectionKey ?? undefined });
    closeCtx();
  }, [closeCtx, contextShownSectionKey, contextMovableItem, trackRowAction]);
  // Multi-select mode's entries. From a row (Move to section ▸ Select several to
  // move…): the mode starts with that row ticked. From a section's menu (Select
  // conversations…): nothing ticked, focus on the section's first row.
  const contextRowKey = ctxMenu?.rowKey ?? null;
  const canSelectSeveralFromRow = contextRowKey !== null && !!serverId;
  // The menu that started it is gone: focus lands on the row the selection starts from.
  const focusSelectionStart = useCallback((rowKey: string | null) => {
    const root = sidebarScrollRef.current;
    root?.ownerDocument.defaultView?.requestAnimationFrame(() => sidebarRowButton(root, rowKey)?.focus());
  }, []);
  const selectSeveralFromRow = useCallback(() => {
    if (contextRowKey === null || !serverId) return;
    setSidebarSelection(startSidebarSelection(serverId, contextRowKey));
    closeCtx();
    focusSelectionStart(contextRowKey);
  }, [closeCtx, contextRowKey, focusSelectionStart, serverId]);
  const sidebarSelecting = isSidebarSelecting(sidebarSelection);
  const selectConversationsInContextSection = useCallback(() => {
    if (!sectionCtxMenu || !serverId) return;
    const sectionKey = sidebarSectionOrderKey(sectionCtxMenu.section);
    const containerId = sectionKey === "system:pinned" ? SIDEBAR_PINNED_CONTAINER_ID
      : sectionKey === "system:joint" ? SIDEBAR_JOINT_CHANNELS_CONTAINER_ID
      : sectionKey === "system:channels" ? SIDEBAR_CHANNELS_CONTAINER_ID
      : sectionKey === "system:dms" ? SIDEBAR_DMS_CONTAINER_ID
      : sidebarCustomContainerId(sectionKey);
    // The section's first row on screen; a folded section has none to focus.
    const container = Array.from(sidebarScrollRef.current?.querySelectorAll<HTMLElement>("[data-sidebar-dnd-container]") ?? [])
      .find((candidate) => candidate.dataset.sidebarDndContainer === containerId);
    const firstRow = container?.querySelector<HTMLElement>("[data-sidebar-drag-item]")?.dataset.sidebarDragItem ?? null;
    setSidebarSelection(startSidebarSelection(serverId, null, firstRow));
    closeSectionCtx();
    focusSelectionStart(firstRow);
  }, [closeSectionCtx, focusSelectionStart, sectionCtxMenu, serverId]);
  return {
    canSelectSeveralFromRow, selectSeveralFromRow, sidebarSelecting, selectConversationsInContextSection,
    contextCustomSection, contextMovableItem, contextPlacement, contextItemPinned, closeCreateChannelDialog,
    closeCreateJointChannelDialog, closeDeleteConfirm, confirmDelete, closeArchiveConfirm, confirmArchive,
    closeLeaveConfirm, confirmLeave, trackReadToggle, trackNotificationChoice, closeSectionDialog, sectionAddCandidates, submitCreateSection,
    editSectionConversations, submitAddToSection, submitEditSection, closeDeleteSectionConfirm,
    confirmDeleteSection, selectSectionSortMode, toggleJoinedChannelsOnlyFromMenu,
    toggleHideEmptySectionsFromMenu, renameContextSection, createSectionFromSectionMenu,
    deleteContextSection, createChannelFromSurfaceMenu, createJointChannelFromSurfaceMenu,
    createSectionFromSurfaceMenu, ctxChannel, ctxHumanDmChannel, ctxDmChannel, ctxAgent,
    ctxAgentDmChannelId, ctxAgentLoungeChannelId, ctxLoungeAgentDmId, ctxMuteTarget, toggleContextActivityMute, contextNotificationLevelTarget,
    toggleContextChannelPin, archiveContextChannel, leaveContextChannel, toggleContextHumanPin,
    toggleContextDmPin, toggleContextAgentPin, closeContextDm, ctxLounge, toggleContextLoungePin,
    closeContextLounge,
    moveContextItemToPinned, moveContextItemToSection, moveContextItemToHome, createSectionWithContextItem,
    contextHomeLabelId, contextItemHome, contextCurrentSectionId,
    canOpenContextInNewWindow, openContextInNewWindow,
  };
}

export type SidebarMenuActions = ReturnType<typeof useSidebarMenuActions>;
