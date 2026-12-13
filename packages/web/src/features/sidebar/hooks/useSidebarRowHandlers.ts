import { useCallback } from "react";
import { useIntl } from "react-intl";
import { useChannelStore } from "../../../store/channelStore";
import type { Channel } from "../../../store/channelStore";
import type { Agent } from "../../../store/agentStore";
import { useServerStore } from "../../../store/serverStore";
import { useThreadStore } from "../../../store/threadStore";
import { useProfileStore } from "../../../store/profileStore";
import { canUseChatObjectWindow, isChatNewWindowClick, openChatInWindowOrWarn } from "../../objectWindows";
import { opensProfileInPanel } from "../../members/useMembersProfileRedirect";
import { useLongPress } from "../../../hooks/useLongPress";
import { capturePointAnchor } from "../../../components/ui/popupAnchor";
import { useOpenAgentLounge } from "../../../components/agent/agentLounge";
import { readAgentConversationSideNow } from "../../../components/agent/agentConversationSideMemory";
import { showToast } from "../../../components/toastBridge";
import { sidebarRowKeyOf } from "../sidebarContextMenu";
import type { CtxMenu } from "../sidebarContextMenu";
import { extendSidebarSelection, sidebarRowClickIntent, sidebarSelectionForServer, startSidebarSelection, toggleSidebarSelectionKey } from "../selection/sidebarSelection";
import { trackSidebarAction } from "../../../analytics/entries";
import { trackSidebarRowAction } from "../sidebarActionTracking";
import type { SidebarAgentLounge } from "../sidebarDisplayItems";
import type { SidebarSortSection } from "../sections/sidebarSortSections";
import type { SidebarData } from "./useSidebarData";
import type { SidebarViewState } from "./useSidebarViewState";
import type { SidebarSync } from "./useSidebarSync";
import { LONG_PRESS_OWNER_PROPS } from "../../../lib/longPressOwner";
import { channelDisplayName } from "../../../components/agent/channelDisplayName";

/* oxlint-disable react-hooks/exhaustive-deps -- the dependency arrays are the single Sidebar component's,
 * unchanged (#proj-frontend:#27). What the rule misses here are the useState setters and useRef objects
 * of earlier Sidebar hooks, which are stable across renders. */
/**
 * Row selection, DM opening and context-menu opening handlers, stable so the
 * memo'd rows skip re-renders.
 */
export function useSidebarRowHandlers(data: SidebarData, view: SidebarViewState, sync: SidebarSync) {
  const { formatMessage } = useIntl();
  const {
    channelRowsDisplayOnlyRef, setSidebarOpen, nav, setCtxMenu,
    setSidebarSelection, sidebarSelectingRef, sidebarSelectionOrderRef,
  } = data;
  const {
    setSectionCtxMenu, setSidebarSurfaceCtxMenu, setOpenSortMenu,
  } = view;
  const { markUnreadSidebarItemRead, longPressTargetRef, onLongPress } = sync;

  const channelLongPress = useLongPress(onLongPress);
  // useLongPress returns a NEW object literal each render but stable method refs;
  // destructure the stable members so downstream useCallbacks don't depend on the
  // unstable object identity.
  const longPressSuppressRef = channelLongPress.suppressClickRef;
  const { onTouchStart: lpTouchStart, onTouchEnd: lpTouchEnd, onTouchMove: lpTouchMove, onTouchCancel: lpTouchCancel } = channelLongPress;

  // Stryker disable all: pre-existing touch forwarding is outside the workspace mutation corpus.
  const makeLongPressHandlers = useCallback((type: CtxMenu["type"], id: string) => ({
    onTouchStart: (e: React.TouchEvent) => {
      longPressTargetRef.current = { type, id };
      lpTouchStart(e);
    },
    onTouchEnd: (e: React.TouchEvent) => lpTouchEnd(e),
    onTouchMove: (e: React.TouchEvent) => lpTouchMove(e),
    onTouchCancel: () => lpTouchCancel(),
    // The hold is the row's menu: the tooltips inside leave it alone (DS Tooltip › Touch screens).
    ...LONG_PRESS_OWNER_PROPS,
  }), [lpTouchStart, lpTouchEnd, lpTouchMove, lpTouchCancel]);
  // Stryker restore all

  // Multi-select mode: a row's click, seen on its drag box before the row's own
  // handler (SortableSidebarItem `onRowClick`). True when the click was the
  // mode's (the row then never hears it): Shift-click starts selecting with
  // that row; while selecting a click ticks or clears the row, Shift-click
  // ticks the run to it, and no click opens a row. ⌘/Ctrl-click stays "Open in
  // new window" and never ticks (sidebarRowClickIntent).
  const handleRowSelectionClick = useCallback((rowKey: string, event: React.MouseEvent): boolean => {
    const serverId = useServerStore.getState().current?.id ?? null;
    const selecting = sidebarSelectingRef.current;
    const intent = sidebarRowClickIntent(event, selecting, isChatNewWindowClick(event) && canUseChatObjectWindow(serverId));
    // Device rows shown while the list loads are display only: no selecting either.
    if (intent === "open" || !serverId || (!selecting && channelRowsDisplayOnlyRef.current)) return false;
    event.preventDefault();
    event.stopPropagation();
    // The click after a long press is not a press of the row.
    if (intent === "ignore" || longPressSuppressRef.current) return true;
    if (intent === "enter") {
      setSidebarSelection(startSidebarSelection(serverId, rowKey));
    } else if (intent === "range") {
      const order = sidebarSelectionOrderRef.current;
      setSidebarSelection((previous) => extendSidebarSelection(sidebarSelectionForServer(previous, serverId), order, rowKey));
    } else {
      setSidebarSelection((previous) => toggleSidebarSelectionKey(sidebarSelectionForServer(previous, serverId), rowKey));
    }
    return true;
  }, [longPressSuppressRef]);

  const openConversationInWindow = useCallback((
    channelId: string,
    event?: React.MouseEvent<HTMLButtonElement>,
    title?: string,
  ): boolean => {
    if (!event || !isChatNewWindowClick(event)) return false;
    const result = openChatInWindowOrWarn(channelId, {
      from: event.currentTarget,
      title,
    }, formatMessage);
    if (result === "disabled") return false;
    event.preventDefault();
    return true;
  }, [formatMessage]);

  // Stryker disable all: route-specific host wiring is contract-pinned and browser-smoke verified.
  const handleSelectChannel = useCallback((
    channel: Channel,
    _clickCount = 1,
    event?: React.MouseEvent<HTMLButtonElement>,
  ) => {
    if (longPressSuppressRef.current) return;
    if (openConversationInWindow(channel.id, event, channel.name ? channelDisplayName(channel, { formatMessage }).label : undefined)) return;
    markUnreadSidebarItemRead(channel.id);
    nav.toChannel(channel.id);
    setSidebarOpen(false);
  }, [formatMessage, longPressSuppressRef, markUnreadSidebarItemRead, nav, openConversationInWindow, setSidebarOpen]);
  // Stryker restore all

  const openDmSurface = useCallback(
    (dmChannelId: string) => {
      markUnreadSidebarItemRead(dmChannelId);
      nav.toDm(dmChannelId);
      setSidebarOpen(false);
    },
    // Stryker disable next-line ArrayDeclaration: callback freshness is exercised by sidebar navigation DOM tests; replacing the dependency list is not observable in the focused mutation lifecycle.
    [markUnreadSidebarItemRead, nav, setSidebarOpen],
  );

  // Stryker disable all: route-specific host wiring is contract-pinned and browser-smoke verified.
  const handleSelectDm = useCallback((
    dmChannelId: string,
    _clickCount = 1,
    event?: React.MouseEvent<HTMLButtonElement>,
  ) => {
    if (longPressSuppressRef.current) return;
    if (openConversationInWindow(dmChannelId, event)) return;
    openDmSurface(dmChannelId);
  }, [longPressSuppressRef, openConversationInWindow, openDmSurface]);
  // Stryker restore all

  // The computer open in the side panel (`?profile=computer:<id>`), selected in the list beside it.
  const openComputerId = useProfileStore((s) => (s.profileType === "computer" ? s.profileId : null));

  // Stryker disable all: pre-existing singleton-panel cleanup is outside the workspace mutation corpus.
  const closeRightPanel = useCallback(() => {
    useProfileStore.getState().closeProfile();
    useThreadStore.getState().closeThread();
  }, []);
  // Stryker restore all

  const handleSelectAgent = useCallback((agentId: string, _clickCount = 1) => {
    if (longPressSuppressRef.current) return;
    setSidebarOpen(false);
    // Where /agent/<id> would only redirect to the profile panel (desktop, not
    // the host app: useMembersProfileRedirect), open the panel over the page
    // the list sits beside. A phone keeps the profile as its own page.
    if (opensProfileInPanel()) {
      useThreadStore.getState().closeThread();
      useProfileStore.getState().openProfile("agent", agentId);
      return;
    }
    nav.toAgent(agentId);
    closeRightPanel();
  }, [closeRightPanel, longPressSuppressRef, nav, setSidebarOpen]);
  // Stryker restore all

  // Combined select for agent DM rows: open the existing DM if there is one,
  // otherwise navigate to the agent profile (or resolve the DM when Cmd/Ctrl-clicked). Stable so <AgentDmRow> stays memo'd.
  // Stryker disable all: typed routing is covered by channel/agent browser smoke.
  const handleSelectAgentDm = useCallback((
    agent: Agent,
    dmId: string | undefined,
    clickCount = 1,
    event?: React.MouseEvent<HTMLButtonElement>,
  ) => {
    if (dmId) {
      handleSelectDm(dmId, clickCount, event);
      return;
    }
    if (longPressSuppressRef.current) return;
    if (event && isChatNewWindowClick(event) && canUseChatObjectWindow(useServerStore.getState().current?.id ?? null)) {
      event.preventDefault();
      const from = event.currentTarget;
      void useChannelStore.getState().openDM(agent.id).then((dm) => {
        const result = openChatInWindowOrWarn(dm.id, { from }, formatMessage);
        if (result === "disabled") openDmSurface(dm.id);
      }).catch(() => {
        showToast({ title: formatMessage({ id: "agent.lounge.openPrivateFailed" }), type: "error" });
      });
      return;
    }
    handleSelectAgent(agent.id, clickCount);
  }, [formatMessage, handleSelectAgent, handleSelectDm, longPressSuppressRef, openDmSurface]);
  // Stryker restore all

  // Agent Lounge v0: the Lounge row under an agent's DM row. It is listed
  // only once the Lounge exists, so it opens it directly.
  const handleSelectLounge = useCallback((
    loungeChannelId: string,
    event?: React.MouseEvent<HTMLButtonElement>,
  ) => {
    if (longPressSuppressRef.current) return;
    if (openConversationInWindow(loungeChannelId, event)) return;
    markUnreadSidebarItemRead(loungeChannelId);
    nav.toChannel(loungeChannelId);
    setSidebarOpen(false);
  }, [formatMessage, longPressSuppressRef, markUnreadSidebarItemRead, nav, openConversationInWindow, setSidebarOpen]);

  // Agent Lounge v0, default entry: an agent's row that stands for its Lounge
  // reopens the side last open for that agent (agentConversationSideMemory):
  // your DM with it (`dmId`, as a DM row's click opens it) when that was
  // "private" and you have one, else the Lounge. One the sidebar knows opens as
  // the Lounge row did; otherwise POST /agents/:id/lounge makes it (the first
  // click) and goes there (useOpenAgentLounge: a toast if that fails). No
  // product event: a sidebar row's click sends none, for a DM or a Lounge.
  const openAgentLounge = useOpenAgentLounge();
  const handleSelectAgentLounge = useCallback((
    lounge: SidebarAgentLounge,
    event?: React.MouseEvent<HTMLButtonElement>,
    dmId?: string,
  ) => {
    if (longPressSuppressRef.current) return;
    if (dmId && readAgentConversationSideNow(lounge.agentId) === "private") {
      handleSelectDm(dmId, event?.detail ?? 1, event);
      return;
    }
    const channelId = lounge.entry?.channelId;
    if (channelId) {
      handleSelectLounge(channelId, event);
      return;
    }
    if (event && isChatNewWindowClick(event) && canUseChatObjectWindow(useServerStore.getState().current?.id ?? null)) {
      event.preventDefault();
      const from = event.currentTarget;
      void useChannelStore.getState().openLounge(lounge.agentId).then((opened) => {
        const result = openChatInWindowOrWarn(opened.channel.id, { from }, formatMessage);
        if (result === "disabled") {
          markUnreadSidebarItemRead(opened.channel.id);
          nav.toChannel(opened.channel.id);
          setSidebarOpen(false);
        }
      }).catch(() => {
        showToast({ title: formatMessage({ id: "agent.lounge.openFailed" }), type: "error" });
      });
      return;
    }
    setSidebarOpen(false);
    void openAgentLounge(lounge.agentId);
  }, [formatMessage, handleSelectDm, handleSelectLounge, longPressSuppressRef, markUnreadSidebarItemRead, nav, openAgentLounge, setSidebarOpen]);

  const handleSelectMachine = useCallback((machineId: string, _clickCount = 1) => {
    // Stryker disable all: route dispatch is browser-smoke verified.
    if (longPressSuppressRef.current) return;
    // Close first: on desktop the computer opens in the side panel
    // (computerPanel.ts), which a close after the navigation would shut.
    closeRightPanel();
    nav.toComputer(machineId);
    setSidebarOpen(false);
  }, [closeRightPanel, longPressSuppressRef, nav, setSidebarOpen]);
  // Stryker restore all

  // Stryker disable all: pre-existing context-menu dispatch is outside the workspace mutation corpus.
  const openCtxMenu = useCallback((e: React.MouseEvent, type: CtxMenu["type"], id: string) => {
    e.preventDefault();
    e.stopPropagation();
    if (type === "channel" && channelRowsDisplayOnlyRef.current) return;
    // While selecting, the bar acts on the ticked rows: no row has a menu of its own.
    if (sidebarSelectingRef.current) return;
    // Skip if useLongPress already opened the menu (prevents double-open on mobile)
    if (longPressSuppressRef.current) return;
    setSectionCtxMenu(null);
    setSidebarSurfaceCtxMenu(null);
    trackSidebarRowAction("open_menu", { type, id });
    const target = e.currentTarget instanceof Element ? e.currentTarget : null;
    setCtxMenu({ anchor: capturePointAnchor(e.clientX, e.clientY, target), type, id, rowKey: sidebarRowKeyOf(target) });
  }, [longPressSuppressRef]);
  // Stryker restore all

  // Stryker disable all: pointer coordinates and portal placement are browser-smoke verified.
  const openSectionCtxMenu = useCallback((event: React.MouseEvent, section: SidebarSortSection | `custom:${string}`) => {
    event.preventDefault();
    event.stopPropagation();
    setCtxMenu(null);
    setSidebarSurfaceCtxMenu(null);
    setOpenSortMenu(null);
    trackSidebarAction("open_menu", "section_menu");
    const target = event.currentTarget instanceof Element ? event.currentTarget : null;
    setSectionCtxMenu({ anchor: capturePointAnchor(event.clientX, event.clientY, target), section });
  }, []);
  // Stryker restore all

  const openSidebarSurfaceCtxMenu = useCallback((event: React.MouseEvent) => {
    const target = event.target as HTMLElement;
    if (target.closest("button, a, input, textarea, select, [role='menuitem']")) return;
    event.preventDefault();
    setCtxMenu(null);
    setSectionCtxMenu(null);
    setOpenSortMenu(null);
    trackSidebarAction("open_menu", "surface_menu");
    const surface = event.currentTarget instanceof Element ? event.currentTarget : null;
    setSidebarSurfaceCtxMenu({ anchor: capturePointAnchor(event.clientX, event.clientY, surface) });
  }, []);

  return {
    makeLongPressHandlers, handleSelectChannel, handleSelectDm, openComputerId, handleSelectAgentDm,
    handleSelectLounge, handleSelectAgentLounge, handleSelectMachine, openCtxMenu, openSectionCtxMenu, openSidebarSurfaceCtxMenu,
    handleRowSelectionClick,
  };
}

export type SidebarRowHandlers = ReturnType<typeof useSidebarRowHandlers>;
