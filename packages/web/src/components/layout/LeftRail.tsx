import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { isHostShell } from "../../embed";
import { useIntl } from "react-intl";
import {
  Activity,
  Blocks,
  Bookmark,
  CircleHelp,
  Monitor,
  PanelLeftClose,
  PanelLeftOpen,
  Search,
  Settings,
  Users,
  ListTodo,
} from "lucide-react";
import { loadArtifactsDashboard } from "../../apps/artifacts";
import { loadTasksPage } from "../task/tasksPage/tasksPageChunk";
import { loadComputersRack } from "../../features/computer/computersRackChunk";
import { loadMembersPage } from "../../features/members/membersPageChunk";
import { loadThreadsInbox } from "../../features/thread/threadsInboxChunk";
import { useFeedbackUnread } from "../../feedback/useFeedbackUnread";
import { useAuthStore } from "../../store/authStore";
import { useServerStore } from "../../store/serverStore";
import type { Server } from "../../store/serverStore";
import { useMessageStore } from "../../store/messageStore";
import { useInboxStore } from "../../store/inboxStore";
import { hasUnreadFollowedTaskConversation, useThreadStore } from "../../store/threadStore";
import { useChannelStore } from "../../store/channelStore";
import { useMachineStore } from "../../store/machineStore";
import { SERVER_NOTIFICATION_PREFS_UPDATED_EVENT } from "../../store/events/notificationPrefsEvents";
import type { RailMode } from "../../hooks/useSidebarTab";
import { useRailMode } from "../../hooks/useSidebarTab";
import { useAppNavigate } from "../../hooks/useAppNavigate";
import { useRailPageOpener } from "./railPlaceActions";
import { trackActivityOpen } from "../../analytics/activity";
import { trackNavEntrySelected } from "../../analytics/navigation";
import {
  hasCurrentServerActivityUnread,
  hasOtherServerActivityUnread,
} from "../../utils/serverUnreadSummary";
import { countMachinesNeedingAttention } from "../../utils/computerUpgradeIndicator";
import { useComputerAttentionDot, useMarkComputerAttentionSeen } from "../../hooks/useComputerAttentionDot";
import { useAppsPageAttention } from "./serverPagesAttention";
import { useArtifactsRailShown } from "./artifactsRailEntry";
import { PublicServerSwitcherTrigger } from "./PublicServerSwitcherTrigger";
import { RailTabButton } from "./RailTabButton";
import AvatarSlot from "../ui/AvatarSlot";
import ServerSwitcherMenu from "../ui/ServerSwitcherMenu";
import {
  AppRailFooter,
  AppRailHeader,
  AppRailItem,
  AppRailItemAttention,
  AppRailItemIcon,
  AppRailNav,
  AppRailRoot,
  AppShellSidebarTrigger,
  DropdownMenu,
  DropdownMenuTrigger,
  Popover,
  PopoverTrigger,
} from "@botiverse/raft-ui";
import { MessageIcon, ArtifactIcon } from "@botiverse/ricons";
import Tooltip from "../ui/Tooltip";
import { labelWithShortcut } from "../ui/LabelWithShortcut";
import { HELP_MENU_TRIGGER_ID } from "../../features/keyboard-shortcuts/shortcutHelpStore";
import { deferredModule, useFirstScreenDone } from "../../boot/deferredUi";
import { loadedModule } from "../../boot/sharedModule";

// The Help menu's code, fetched in the background after the first screen. The
// menu opens only once it is in (handleHelpMenuOpenChange): opened while its
// popup was still a Suspense fallback, a menu closed in that window (a hover
// passing over "?") never finished closing, and its popup showed up later and
// stayed, over whatever page came next (#triage:#692).
const loadHelpMenu = deferredModule(() => import("./HelpMenu"));
type HelpMenuModule = Awaited<ReturnType<typeof loadHelpMenu>>;
import NotificationTrigger, { PendingNotificationTrigger } from "./NotificationTrigger";
import { useShellPending } from "./shellPending";
import { RailPlacesNav } from "./RailPlacesNav";
import { SortableRailTabs } from "./SortableRailTabs";
import { useRailPlacesOn } from "./railPlaces";
import { useRailDragging } from "./railDrag";
import { useRailPlaceUnavailableOn } from "../../store/railPlacesStore";
import type { RailBuiltInTab } from "./RailPlacesNav";
import type { RailBuiltInPlaceId } from "@botiverse/raft-shared";
import { hasChatAttentionUnread, selectChatAttentionChannelIds } from "../../utils/chatAttentionUnread";
import { useShallow } from "zustand/react/shallow";
import { useShortcutBinding } from "../../features/shortcuts/useShortcutBinding";
import { SIDEBAR_TOGGLE_ID, useSidebarSlotHidden } from "./sidebarToggle";
import type { SidebarSlotColumn } from "./sidebarToggle";
import { markMobileAppSeen, shouldShowMobileAppBadge } from "./mobileAppBadge";

// Narrow vertical rail to the left of the Sidebar. Hosts, top to bottom:
// 1. Server avatar / switcher button (clicking opens a flyout to switch servers)
// 2. Rail mode buttons. The selection derives from the URL.
//
// Rail mode is path-based, read through the route table
// (navigation/surfaces.ts). Clicking a rail button lands on that tab's place
// (hooks/placeMemory.ts: its last page with only the page's own params, never
// a pane), or on the tab's home with nothing remembered.
//
// Hidden on mobile root inline view: mobile already has its own bottom tab bar
// and the sidebar is the whole main area, so a second vertical rail there would
// just steal width.
const EMPTY_SERVER_UNREAD_COUNTS = {};

const TOOLTIP_CONTENT_PROPS = {
  left: { side: "left" },
  right: { side: "right" },
} as const;

// Double-clicking Activity jumps straight to the first unread entry.
export function focusFirstUnreadActivity() {
  useInboxStore.getState().setPendingFocusKind("first-unread");
  void useInboxStore.getState().loadInbox({ reset: true, reason: "manual" });
}

interface LeftRailProps {
  hidden?: boolean;
  /** The top bar owns the server switcher, search and notifications, so the rail drops them. */
  topBar?: boolean;
  /** The column in the shell's sidebar slot can collapse here (desktop, a route
   *  with a sidebar, or Activity's list beside an opened conversation): show
   *  its toggle, which reads and flips that column's own remembered state. */
  sidebarToggle?: SidebarSlotColumn | null;
  publicProjection?: PublicLeftRailProjection;
}

export interface PublicLeftRailProjection {
  server: Pick<Server, "id" | "name" | "slug" | "avatarUrl">;
  authenticated: boolean;
  showHelp: boolean;
  activeMode: "chat" | "settings";
  onSelectMode: (mode: "chat" | "settings") => void;
  onSelectSettingsTab: (tab: "about" | "feedback") => void;
  onAnonymousServerSelection: () => void;
}

export function LeftRail({ hidden, topBar = false, sidebarToggle = null, publicProjection }: LeftRailProps) {
  // Display-language (react-intl) — layout namespace. Rail tab labels feed both
  // raft-ui Tooltip content and `aria-label`, so they must come from the catalog,
  // not literals.
  const { formatMessage } = useIntl();
  // A server still being resolved: the rail draws, but asks for and marks nothing.
  const pending = useShellPending();
  // While a place is dragged no rail tooltip shows (railDrag).
  const railDragging = useRailDragging();
  // Read once the first screen is done (boot/deferredUi).
  const firstScreenDone = useFirstScreenDone();
  const feedbackUnread = useFeedbackUnread(!hidden && !publicProjection && !pending && firstScreenDone);
  const currentUserId = useAuthStore((s) => s.user?.id ?? null);
  const server = useServerStore((s) => s.current);
  const isGuest = server?.role === "guest";
  const servers = useServerStore((s) => s.servers);
  // Public discovery rows retain their gray row-level unread marker, but only
  // joined channels and DMs participate in the global pink Chat attention dot.
  // Keep the channel-id projection shallow so high-frequency channel activity
  // updates do not churn this rail subscription.
  // Muted rows show a quiet count, so they only light Chat where the row
  // itself does (a muted channel's @you marker; never a muted DM).
  const chatLoudChannelIds = useChannelStore(useShallow((s) =>
    selectChatAttentionChannelIds(s.channels, s.dmChannels).loud,
  ));
  const chatMutedChannelIds = useChannelStore(useShallow((s) =>
    selectChatAttentionChannelIds(s.channels, s.dmChannels).mutedChannels,
  ));
  const hasLocalChatUnread = useMessageStore((s) =>
    hasChatAttentionUnread({ loud: chatLoudChannelIds, mutedChannels: chatMutedChannelIds }, s.unreadCounts, s.mentionFlags),
  );
  // Keep this subscription on 0↔nonzero / accepted-window edges rather than
  // every count. Once Activity accepts a fresh server window, totalUnreadCount
  // owns the current-server dot; the cached cross-server summary remains only
  // a pre-load hint and cannot resurrect a read dot.
  const [hasAcceptedActivityWindow, hasActivityTotalUnread, hasPreloadActivityUnread] = useInboxStore(useShallow((s) => [
    s.hasAcceptedWindow,
    // Object rows (Artifacts) count apart from the conversations' (shared activityObjectsContract).
    s.totalUnreadCount + s.objectUnreadCount > 0,
    s.activeUnreadCount > 0,
  ] as const));
  // Tasks dot (#757): a followed task conversation has unread replies, by the
  // same followed list (and read cursor) as the board's per-task pixel.
  const hasTaskConversationUnread = useThreadStore(hasUnreadFollowedTaskConversation);
  const [computerAttentionCount, machineCount] = useMachineStore(useShallow((s) => [
    countMachinesNeedingAttention(s.machines),
    s.machines.length,
  ] as const));
  // Raft DS › Attention dots (raft-design #620): the dot marks an unseen
  // change; opening Computers sees it. The tooltip still counts the state.
  const showComputerAttentionDot = useComputerAttentionDot();
  const computerAttentionTooltip = showComputerAttentionDot && computerAttentionCount > 0
    ? formatMessage(
        { id: "layout.leftRail.computersNeedAttentionSummary" },
        { count: computerAttentionCount, total: machineCount },
      )
    : undefined;
  const { railMode, currentMode, selectRailMode, savedPage } = useRailMode();
  const nav = useAppNavigate();
  // How an App's place opens (the page opener's rail rules): registered once, here, where the router is.
  useRailPageOpener();
  // A Guest has no sidebar, so no Saved row in it (shellRouteLayout): its
  // Saved list has a rail entry of its own, selected on the Saved page in
  // place of Chat. A member's Saved stays the Chat sidebar's row.
  // An App's place that isn't usable any more covers the main area with its
  // empty state (RailPlaceUnavailable): the page under it isn't what is on
  // screen, so no rail item is selected while it shows.
  const unavailableShown = useRailPlaceUnavailableOn(server?.id);
  const selectedMode: RailMode | null = unavailableShown ? null : railMode;
  const guestSavedActive = isGuest && savedPage && !unavailableShown;
  const chatActive = selectedMode === "chat" && !guestSavedActive;
  const openGuestSaved = useCallback(() => {
    trackNavEntrySelected("saved", "rail", guestSavedActive);
    nav.toSaved();
  }, [guestSavedActive, nav]);
  // The Computers list is in view whenever the rail is in Computers mode
  // (the /computers root or a computer's detail): that sees its attention.
  useMarkComputerAttentionSeen(railMode === "computers" && !isGuest && !pending);
  // Apps (#proj-apps task #22): owners and admins see a dot while an App waits
  // for them; it goes out once that is handled (server computed), not on a visit.
  const appsAttention = useAppsPageAttention({ enabled: !hidden && !publicProjection && !pending && !isGuest });
  const showArtifacts = useArtifactsRailShown(pending);
  // The person's places (with workspace_tabs_v0): off, or while the flag loads, the
  // rail of v1.38.3 (SortableRailTabs: every tab in the account's order).
  const railPlacesOn = useRailPlacesOn({ pending, prefetch: false });

  const [showServerMenu, setShowServerMenu] = useState(false);
  const [showHelpMenu, setShowHelpMenu] = useState(false);
  // Set the first time the menu opens, and kept: HelpMenu stays mounted for
  // what outlives the menu (the community agreement dialog).
  const [helpMenuModule, setHelpMenuModule] = useState<HelpMenuModule | null>(null);
  const handleHelpMenuOpenChange = useCallback((nextOpen: boolean, details?: { reason?: string; trigger?: Element }) => {
    if (!nextOpen) {
      setShowHelpMenu(false);
      return;
    }
    const ready = loadedModule(loadHelpMenu);
    if (ready) {
      setHelpMenuModule(ready);
      setShowHelpMenu(true);
      return;
    }
    // Asked for before its code is in: open once it is, for a press, or for a
    // hover or focus still at "?" (a hover that has moved on asks for
    // nothing). A failed download opens nothing; the next open asks again.
    const trigger = details?.trigger;
    const pressed = details?.reason === "trigger-press";
    void loadHelpMenu().then((module) => {
      setHelpMenuModule(module);
      if (pressed || !trigger || trigger.matches(":hover") || trigger === document.activeElement) setShowHelpMenu(true);
    }, () => {});
  }, []);
  const HelpMenu = helpMenuModule?.HelpMenu;
  // Single source of truth: the store owns the cross-server unread summary.
  const serverUnreadCounts = useServerStore((s) => s.serverUnreadCounts);
  const loadServerUnreadSummary = useServerStore((s) => s.loadServerUnreadSummary);

  // One-shot "there is a mobile app now" dot. Read from storage rather than
  // held in a store: it is per user and per device by construction (see
  // mobileAppBadge.ts), and `currentUserId` arrives after the first render on a
  // cold load, so the initial value has to be recomputed once it lands.
  //
  // Initialised lazily, and the effect below is a genuine no-op on mount.
  // Both halves are load-bearing against `leftRailActivityDotSubscription`,
  // which budgets the rail's commits:
  //   - `useState(false)` + effect  → the effect commits on every mount
  //   - identity-guarded setState   → still commits; a bailed-out setState is
  //                                   not a free one
  // Only skipping the call entirely is free. The effect still has to exist,
  // because on a cold load the auth store hydrates after the rail mounts — the
  // lazy value would then be computed with no user and the dot would never
  // appear for that session.
  const [showMobileAppBadge, setShowMobileAppBadge] = useState(
    () => shouldShowMobileAppBadge(currentUserId),
  );
  const badgeUserIdRef = useRef(currentUserId);
  useEffect(() => {
    if (badgeUserIdRef.current === currentUserId) return;
    badgeUserIdRef.current = currentUserId;
    setShowMobileAppBadge(shouldShowMobileAppBadge(currentUserId));
  }, [currentUserId]);
  const dismissMobileAppBadge = useCallback(() => {
    markMobileAppSeen(currentUserId);
    setShowMobileAppBadge(false);
  }, [currentUserId]);

  const _pathBase = useMemo(() => (server ? `/s/${server.slug}` : ""), [server]);

  useEffect(() => {
    if (publicProjection || pending) return;
    // No mount fetch here: App owns the single boot entry for the summary;
    // this effect keeps only the event triggers (prefs change, local-unread
    // edge via the dep below).
    const handleNotificationPrefsUpdated = () => {
      void loadServerUnreadSummary();
    };
    window.addEventListener(SERVER_NOTIFICATION_PREFS_UPDATED_EVENT, handleNotificationPrefsUpdated);
    return () => {
      window.removeEventListener(SERVER_NOTIFICATION_PREFS_UPDATED_EVENT, handleNotificationPrefsUpdated);
    };
    // The store coalesces concurrent calls, so this is a cheap trigger rather
    // than a second fetch. Refresh when local unread appears/clears (flip).
  }, [hasLocalChatUnread, publicProjection, pending, loadServerUnreadSummary]);

  const hasOtherServerUnread = useMemo(
    () => hasOtherServerActivityUnread(servers, server, serverUnreadCounts),
    [servers, server, serverUnreadCounts],
  );
  const currentServerActivityCount = server?.id
    ? serverUnreadCounts[server.id]?.activityUnreadCount
    : undefined;
  const hasActivityUnread = hasCurrentServerActivityUnread({
    hasAcceptedWindow: hasAcceptedActivityWindow,
    hasTotalUnread: hasActivityTotalUnread,
    hasPreloadActiveUnread: hasPreloadActivityUnread,
    summaryUnreadCount: currentServerActivityCount,
  });
  // Chat dot tracks unread in joined channels and DMs only; Activity has its
  // own rail entry, whose dot tracks the server-authoritative Activity count
  // independently of the selected Activity filter.
  const hasChatUnread = hasLocalChatUnread;

  // One rail popup at a time: opening the switcher closes Help.
  const handleServerMenuOpenChange = useCallback((open: boolean) => {
    if (open) setShowHelpMenu(false);
    setShowServerMenu(open);
  }, []);
  const closeServerMenu = useCallback(() => setShowServerMenu(false), []);
  // The switcher opens 8px right of the rail head, 4px below its top.
  const railHeaderRef = useRef<HTMLDivElement | null>(null);
  const closeHelpMenu = useCallback(() => setShowHelpMenu(false), []);
  const railModeSelectors = useMemo(() => {
    const select = (mode: Exclude<RailMode, "activity" | "app">) => () => {
      trackNavEntrySelected(mode === "chat" ? "home" : mode, "rail", currentMode === mode);
      selectRailMode(mode);
    };
    return {
      search: select("search"),
      chat: select("chat"),
      tasks: select("tasks"),
      members: select("members"),
      computers: select("computers"),
      apps: select("apps"),
      settings: select("settings"),
      artifacts: select("artifacts"),
    };
  }, [currentMode, selectRailMode]);
  const handleClassicActivityClick = useCallback((event: React.MouseEvent) => {
    if (event.detail >= 2) return;
    trackActivityOpen("rail");
    trackNavEntrySelected("activity", "rail", currentMode === "activity");
    selectRailMode("activity");
  }, [currentMode, selectRailMode]);
  // The fixed tab (Search, without the top bar), and the built-in places this
  // person can see (flags, a guest's; Chat and Activity always): RailPlacesNav
  // lays the places out in the person's own order on this server, the rest in
  // More.
  const { fixedTabs, builtInPlaces, accountOrderTabs } = useMemo(() => {
    const fixed: RailBuiltInTab[] = [];
    if (!topBar) {
      fixed.push({ id: "search", label: formatMessage({ id: "layout.leftRail.tabSearch" }), icon: <Search size={18} />, active: selectedMode === "search", onSelect: railModeSelectors.search, testId: "left-rail-tab-search" });
    }
    const places: Partial<Record<RailBuiltInPlaceId, RailBuiltInTab>> = {};
    places.chat = { id: "chat", label: formatMessage({ id: "layout.leftRail.tabChat" }), icon: <MessageIcon width={18} height={18} />, active: chatActive, showDot: hasChatUnread, onSelect: railModeSelectors.chat, testId: "left-rail-tab-chat" };
    places.activity = {
      id: "activity",
      label: formatMessage({ id: "layout.leftRail.tabActivity" }),
      icon: <Activity size={18} />,
      active: selectedMode === "activity",
      showDot: hasActivityUnread,
      onSelect: handleClassicActivityClick,
      onDoubleClick: focusFirstUnreadActivity,
      warm: loadThreadsInbox,
      testId: "left-rail-tab-activity",
    };
    places.tasks = { id: "tasks", label: formatMessage({ id: "layout.leftRail.tabTasks" }), icon: <ListTodo size={18} />, active: selectedMode === "tasks", showDot: hasTaskConversationUnread, onSelect: railModeSelectors.tasks, warm: loadTasksPage, testId: "left-rail-tab-tasks" };
    if (showArtifacts) {
      places.artifacts = { id: "artifacts", label: formatMessage({ id: "layout.leftRail.tabArtifacts" }), icon: <ArtifactIcon width={18} height={18} />, active: selectedMode === "artifacts", onSelect: railModeSelectors.artifacts, warm: loadArtifactsDashboard, testId: "left-rail-tab-artifacts" };
    }
    if (!isGuest) {
      places.members = { id: "members", label: formatMessage({ id: "layout.leftRail.tabMembers" }), icon: <Users size={18} />, active: selectedMode === "members", onSelect: railModeSelectors.members, warm: loadMembersPage, testId: "left-rail-tab-members" };
      places.computers = {
        id: "computers",
        label: formatMessage({ id: "layout.leftRail.tabComputers" }),
        icon: <Monitor size={18} />,
        active: selectedMode === "computers",
        showDot: showComputerAttentionDot,
        dotTooltip: computerAttentionTooltip,
        onSelect: railModeSelectors.computers,
        warm: loadComputersRack,
        testId: "left-rail-tab-computers",
      };
      // The server's Apps page; guests have none (#proj-apps task #22).
      places.apps = {
        id: "apps",
        label: formatMessage({ id: "apps.page.title" }),
        icon: <Blocks size={18} />,
        active: selectedMode === "apps",
        showDot: appsAttention.lit,
        dotTooltip: appsAttention.lit ? formatMessage({ id: "apps.page.needsReviewSummary" }) : undefined,
        onSelect: railModeSelectors.apps,
        testId: "left-rail-tab-apps",
      };
    }
    return { fixedTabs: fixed, builtInPlaces: places, accountOrderTabs: [...fixed, ...Object.values(places)] };
  }, [appsAttention.lit, chatActive, computerAttentionTooltip, formatMessage, handleClassicActivityClick, hasActivityUnread, hasChatUnread, hasTaskConversationUnread, isGuest, railModeSelectors, selectedMode, showArtifacts, showComputerAttentionDot, topBar]);
  const guestSaved = isGuest ? (
    <div className="relative flex justify-center">
      <RailTabButton icon={<Bookmark size={18} />} label={formatMessage({ id: "layout.sidebar.saved" })} active={guestSavedActive} onClick={openGuestSaved} testId="left-rail-tab-saved" />
    </div>
  ) : null;
  const selectPublicChatMode = useCallback(() => publicProjection?.onSelectMode("chat"), [publicProjection]);
  const selectPublicSettingsMode = useCallback(() => publicProjection?.onSelectMode("settings"), [publicProjection]);
  const openPublicFeedback = useCallback(() => publicProjection?.onSelectSettingsTab("feedback"), [publicProjection]);
  const openPublicMobileApp = useCallback(() => publicProjection?.onSelectSettingsTab("about"), [publicProjection]);
  const handleAnonymousServerSelection = useCallback(() => {
    publicProjection?.onAnonymousServerSelection();
  }, [publicProjection]);

  const serverInitial = (server?.name || "S").trim().charAt(0).toUpperCase() || "S";

  if (hidden) return null;
  if (publicProjection) {
    // The public rail is the same raft-ui AppRail as the signed-in one.
    const publicServerTriggerLabel = formatMessage(
      { id: "layout.leftRail.switchServerAria" },
      { serverName: publicProjection.server.name },
    );
    // The avatar fills the button, so on selected, and while its server list
    // is open, it shrinks a step and the selected card or the held press tier
    // shows round it as a frame (raft-design states.md#open).
    const publicServerIcon = (
      <AppRailItemIcon>
        <AvatarSlot
          context="panel-header"
          type="server"
          serverAvatarUrl={publicProjection.server.avatarUrl}
          serverInitial={publicProjection.server.name}
          className="group-data-[selected=true]:!size-8 group-aria-expanded:!size-8 md:[@media(max-height:600px)]:!size-8 md:[@media(max-height:600px)]:group-data-[selected=true]:!size-7 md:[@media(max-height:600px)]:group-aria-expanded:!size-7"
        />
      </AppRailItemIcon>
    );
    return (
      <AppRailRoot
        className="hidden shrink-0 pb-2 md:flex"
        data-testid="workspace-left-rail"
        data-public-server-rail="true"
      >
        <AppRailHeader ref={railHeaderRef}>
          {publicProjection.authenticated ? (
            <Popover open={showServerMenu} onOpenChange={handleServerMenuOpenChange}>
              <Tooltip content={publicProjection.server.name} contentProps={TOOLTIP_CONTENT_PROPS.right}>
                <PopoverTrigger
                  render={<PublicServerSwitcherTrigger aria-label={publicServerTriggerLabel} />}
                >
                  {publicServerIcon}
                </PopoverTrigger>
              </Tooltip>
              <ServerSwitcherMenu
                onClose={closeServerMenu}
                serverUnreadCounts={EMPTY_SERVER_UNREAD_COUNTS}
                testId="desktop-server-switcher-menu"
                anchor={railHeaderRef}
                side="right"
                sideOffset={8}
                alignOffset={4}
                className="w-64"
              />
            </Popover>
          ) : (
            <Tooltip content={publicProjection.server.name} contentProps={TOOLTIP_CONTENT_PROPS.right}>
              <PublicServerSwitcherTrigger aria-label={publicServerTriggerLabel} onClick={handleAnonymousServerSelection}>
                {publicServerIcon}
              </PublicServerSwitcherTrigger>
            </Tooltip>
          )}
        </AppRailHeader>
        <AppRailNav>
          <RailTabButton
            icon={<MessageIcon width={18} height={18} />}
            label={formatMessage({ id: "layout.leftRail.tabChat" })}
            active={publicProjection.activeMode === "chat"}
            onClick={selectPublicChatMode}
            testId="left-rail-tab-chat"
          />
        </AppRailNav>
        <AppRailFooter>
          {publicProjection.showHelp ? (
            <DropdownMenu open={showHelpMenu} onOpenChange={handleHelpMenuOpenChange}>
              <div className="relative flex h-11 w-full items-center justify-center">
                <DropdownMenuTrigger
                  render={(
                    <RailTabButton
                      icon={<CircleHelp size={18} />}
                      label={formatMessage({ id: "layout.leftRail.tabHelp" })}
                      onClick={closeServerMenu}
                      testId="left-rail-help"
                      ariaHasPopup="menu"
                      ariaExpanded={showHelpMenu}
                      showTooltip={false}
                      showDot={showMobileAppBadge}
                    />
                  )}
                />
                {HelpMenu ? (
                  <HelpMenu
                    servers={servers}
                    serverSlugOverride={publicProjection.server.slug}
                    onClose={closeHelpMenu}
                    showMobileAppBadge={showMobileAppBadge}
                    onMobileAppOpened={dismissMobileAppBadge}
                    onOpenFeedback={openPublicFeedback}
                    onOpenMobileApp={openPublicMobileApp}
                  />
                ) : null}
              </div>
            </DropdownMenu>
          ) : null}
          <div className="flex h-11 w-full items-center justify-center">
            <RailTabButton
              icon={<Settings size={18} />}
              label={formatMessage({ id: "layout.leftRail.tabSettings" })}
              active={publicProjection.activeMode === "settings"}
              onClick={selectPublicSettingsMode}
              testId="left-rail-settings"
            />
          </div>
        </AppRailFooter>
      </AppRailRoot>
    );
  }
  // HOST-SHELL EMBED: the native WebView owns its chrome; this rail is global app
  // navigation and must not render inside it.
  //
  // Placed AFTER the hooks, not before: an early return ahead of them calls hooks
  // conditionally and breaks the Rules of Hooks (oxlint react-doctor caught exactly
  // that on my first attempt). It is still on the RENDER PATH — the very first frame
  // already returns null — so there is no flash. An effect would paint the rail on
  // frame 1 and delete it on frame 2, which the user sees and no "final DOM"
  // assertion can catch.
  if (isHostShell()) return null;

  return (
    <>
      <AppRailRoot
        className="hidden md:flex"
        data-testid="workspace-left-rail"
      >
      {topBar ? null : (
      <>
      {/* Server switcher (top) */}
      <AppRailHeader ref={railHeaderRef}>
        <Popover open={showServerMenu} onOpenChange={handleServerMenuOpenChange}>
          <Tooltip
            disabled={railDragging}
            content={server?.name || formatMessage({ id: "layout.leftRail.serverFallbackName" })}
            contentProps={TOOLTIP_CONTENT_PROPS.right}
          >
            <PopoverTrigger
              render={(
                <AppRailItem
                  aria-label={formatMessage(
                    { id: "layout.leftRail.switchServerAria" },
                    { serverName: server?.name || formatMessage({ id: "layout.leftRail.serverFallbackName" }) },
                  )}
                  // The workspace block is a rail item: 40, 36 in short
                  // windows. No overflow-hidden: the avatar clips its own
                  // image, and the other-workspace unread dot sits on the
                  // button's corner. `group` lets the avatar read the item's
                  // selected state.
                  className="group size-(--rail-item) p-0 md:[@media(max-height:600px)]:size-9"
                />
              )}
            >
              <AppRailItemIcon className="[&_[data-slot=app-rail-item-attention-mask]]:z-raised [&_[data-slot=app-rail-item-indicator]]:z-raised">
                {/* The avatar fills the button, so on selected, and while the
                    server list is open, it shrinks a step and the selected card
                    or the held press tier shows round it as a frame. */}
                <AvatarSlot
                  context="panel-header"
                  type="server"
                  serverAvatarUrl={server?.avatarUrl}
                  serverInitial={serverInitial}
                  className="group-data-[selected=true]:!size-8 group-aria-expanded:!size-8 md:[@media(max-height:600px)]:!size-8 md:[@media(max-height:600px)]:group-data-[selected=true]:!size-7 md:[@media(max-height:600px)]:group-aria-expanded:!size-7"
                />
                {hasOtherServerUnread ? (
                  <AppRailItemAttention title={formatMessage({ id: "layout.leftRail.serverFallbackName" })} />
                ) : null}
              </AppRailItemIcon>
            </PopoverTrigger>
          </Tooltip>
          <ServerSwitcherMenu
            onClose={closeServerMenu}
            serverUnreadCounts={serverUnreadCounts}
            testId="desktop-server-switcher-menu"
            anchor={railHeaderRef}
            side="right"
            sideOffset={8}
            alignOffset={4}
            className="w-64"
          />
        </Popover>
      </AppRailHeader>
      </>
      )}

      {/* Rail buttons (middle). Mutually-exclusive — at most one is
          highlighted at a time. */}
      {railPlacesOn ? (
      <AppRailNav className="relative min-h-0 w-full overflow-hidden">
        {/* A Guest's Saved list (#triage:#551) follows the places: not one of
            them, since only a Guest has it (raft-shared RAIL_TAB_IDS). */}
        <RailPlacesNav
          fixed={fixedTabs}
          builtIns={builtInPlaces}
          trailingCount={isGuest ? 1 : 0}
          trailing={guestSaved}
        />
      </AppRailNav>
      ) : (
      // workspace_tabs_v0 off: v1.38.3's tabs, all sortable, then a Guest's Saved.
      <AppRailNav className="relative w-full">
        <SortableRailTabs tabs={accountOrderTabs} />
        {guestSaved}
      </AppRailNav>
      )}

      {/* Notification Center trigger — the permanent Bell sits above Help.
          Its pink dot is conditional, but the entry point and empty-state
          drawer remain available even with zero notifications: workspace
          notices collect there instead of stacking warning bars on the page.
          The popup floats to the right of the rail. */}
      <AppRailFooter>
      {/* Collapse / expand the sidebar: an action on the shell, not a
          destination, so it heads the footer tools rather than joining the
          sortable tabs. */}
      {sidebarToggle ? <SidebarToggleRailItem column={sidebarToggle} /> : null}

      {/* With the top bar, the Bell lives in its right region; Help stays here
          above Settings. */}
      {topBar ? null : pending ? <PendingNotificationTrigger flavor="rail-bottom" /> : <NotificationTrigger flavor="rail-bottom" />}

      {/* Each footer item is the bare 40px rail button: the footer's 6px gap
          spaces them like the items above (Raft DS › Rail). */}
      <DropdownMenu open={showHelpMenu} onOpenChange={handleHelpMenuOpenChange}>
        <div className="relative flex w-full justify-center">
          <DropdownMenuTrigger
            // Help opens on a press, never on hover: a menu that pops up as
            // the pointer passes on its way down the rail covers what it was
            // heading for (stdrc, #proj-raft-ui:#354).
            render={(
              <RailTabButton
                icon={<CircleHelp size={18} />}
                label={formatMessage({ id: "layout.leftRail.tabHelp" })}
                onClick={closeServerMenu}
                testId="left-rail-help"
                id={HELP_MENU_TRIGGER_ID}
                ariaHasPopup="menu"
                ariaExpanded={showHelpMenu}
                showTooltip={false}
                showDot={showMobileAppBadge}
              />
            )}
          />
          {HelpMenu ? (
            <HelpMenu
              servers={servers}
              onClose={closeHelpMenu}
              showMobileAppBadge={showMobileAppBadge}
              onMobileAppOpened={dismissMobileAppBadge}
              keyboardShortcuts={!pending}
            />
          ) : null}
        </div>
      </DropdownMenu>


      <div className="flex w-full justify-center">
        <RailTabButton icon={<Settings size={18} />} label={formatMessage({ id: "layout.leftRail.tabSettings" })} active={selectedMode === "settings"} onClick={railModeSelectors.settings} showDot={feedbackUnread > 0} dotTooltip={formatMessage({ id: "layout.systemNotifications.feedbackRepliesTitle" })} testId="left-rail-settings" />
      </div>
      </AppRailFooter>
      </AppRailRoot>
    </>
  );
}

// raft-ui's AppShellSidebarTrigger owns the toggle (aria-expanded, aria-controls
// naming the sidebar slot, the shell's open state); rendered as an AppRailItem
// it sits in the rail like the other footer tools. Its built-in English label
// and native `title` are replaced by the catalog's words and the rail's
// tooltip, which also shows the shortcut.
function SidebarToggleRailItem({ column }: { column: SidebarSlotColumn }) {
  const { formatMessage } = useIntl();
  const sidebarHidden = useSidebarSlotHidden(column);
  const dragging = useRailDragging();
  const label = formatMessage({ id: sidebarHidden ? "layout.leftRail.expandSidebar" : "layout.leftRail.collapseSidebar" });
  // The person's keys (the shortcuts panel); none set, the tooltip is the label alone.
  const shortcut = useShortcutBinding("sidebar");
  return (
    <Tooltip
      disabled={dragging}
      content={shortcut.combos[0] ? labelWithShortcut(label, shortcut.combos[0], formatMessage) : label}
      contentProps={TOOLTIP_CONTENT_PROPS.right}
    >
      <AppShellSidebarTrigger
        render={<AppRailItem className="size-(--rail-item) [@media(max-height:600px)]:h-9 [@media(max-height:600px)]:w-9" />}
        id={SIDEBAR_TOGGLE_ID}
        aria-label={label}
        aria-keyshortcuts={shortcut.ariaKeyShortcuts || undefined}
        title={undefined}
        data-testid="left-rail-sidebar-toggle"
        data-sidebar-column={column}
      >
        <AppRailItemIcon>
          {sidebarHidden
            ? <PanelLeftOpen size={18} aria-hidden="true" />
            : <PanelLeftClose size={18} aria-hidden="true" />}
        </AppRailItemIcon>
      </AppShellSidebarTrigger>
    </Tooltip>
  );
}

export default LeftRail;
