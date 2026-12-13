// The web's half of the host's command channel (RaftDesktopBridge.commands):
// native input the web cannot receive itself — the desktop app's menus,
// trackpad swipe, mouse side buttons, raft:// links and notification clicks —
// arrives as one typed HostCommand, and the web executes it here with its own
// router, history and stores. The shell only translates input; it never knows
// a route, a store or a DOM node.

import { useEffect, useLayoutEffect, useRef } from "react";
import { useNavigate } from "react-router-dom";
import type { NavigateFunction } from "react-router-dom";
import { desktopRouteFromPath } from "@botiverse/raft-shared";
import type { HostCommand } from "@botiverse/raft-shared";
import { afterFirstScreen } from "../boot/deferredUi";
import { useAuthStore } from "../store/authStore";
import { useServerStore } from "../store/serverStore";
import type { Server } from "../store/serverStore";
import { useNotificationSettingsStore } from "../store/notificationSettingsStore";
import { pausedUntilForMinutes } from "../notifications/pause";
import { requiresAccountProfileSetup } from "../utils/accountProfileSetup";
import { getDesktopBridge } from "../utils/desktopBridge";
import { accessTokenSubject, isAccessTokenExpired } from "../utils/hostAccessTokenSync";
import { markMessageLinkHandOff } from "../utils/messageLinkLanding";
import { getServerSwitcherTarget } from "../utils/serverSwitcherNavigation";
import { serverSlugOfPath } from "../utils/serverSlugOfPath";
import { resolveServerSwitch } from "../utils/serverSwitchTarget";
import { prewarmServerView, readServerViewMru, recordServerViewVisit, switchOrNavigateServer } from "./serverViews";
import { navigateToServerInPlace } from "../navigation/serverSwitch";
import { hasOpenLayer, onlySwitchServerThroughLayerOpen } from "../components/topbar/layerGuard";
import { useHistoryStep, useHistoryTracker } from "../components/topbar/historyNavigation";
import { useMachineStore } from "../store/machineStore";
import { getLocalComputerSnapshot } from "../components/machine/localComputer/localComputerStore";
import { correlateSelfMachine } from "../components/machine/localComputer/localComputerLogic";
import { thisDevicePath } from "../components/machine/localComputer/thisDeviceRoute";
import { openObjectWindowInMain, reloadObjectWindow } from "../features/objectWindows/objectWindowStore";
import { pressShortcutKey } from "../features/shortcuts/dispatcher";
import { openDownloadsPanel } from "../features/downloads/downloadsPanelStore";

export interface HostCommandDeps {
  navigate: (to: string) => void;
  /** A guarded step to the nearest place (historyNavigation.ts). */
  stepHistory: (direction: "back" | "forward") => void;
  /** A dismiss-on-outside layer (dialog, menu) is open. */
  layerOpen: () => boolean;
  /**
   * The only layer open is one the Server menu may switch servers through: a
   * setup step whose own Switch server is enabled (layerGuard.ts
   * SWITCH_SERVER_THROUGH_ATTR). Absent: none is.
   */
  onlySwitchThroughLayerOpen?: () => boolean;
}

/** Execute one host command. Unknown or malformed commands do nothing. */
export function executeHostCommand(command: HostCommand, deps: HostCommandDeps): void {
  switch (command?.type) {
    case "history":
      if (command.direction === "back" || command.direction === "forward") deps.stepHistory(command.direction);
      return;
    case "open-settings": {
      const slug = useServerStore.getState().current?.slug;
      if (slug) deps.navigate(`/s/${slug}/settings`);
      return;
    }
    case "switch-server": {
      // Menu accelerators fire even with a dialog / menu open (you can't click
      // the switcher then). Switching under a server-scoped dialog would leave
      // it acting on the new server, so an open layer owns the keyboard.
      // Except a setup step on its own whose Switch server is enabled: it
      // belongs to its server's page (MainLayout, keyed by server) and that
      // link is its own way out, so the menu does what the link would. A busy
      // step (the link disabled) or anything open on it (Start over's confirm,
      // a menu or popover) still owns the keyboard.
      if (deps.layerOpen() && !deps.onlySwitchThroughLayerOpen?.()) return;
      const { servers, current } = useServerStore.getState();
      const target = resolveServerSwitch(servers, current?.id ?? null, command);
      if (!target) return;
      switchOrNavigateServer({
        server: target,
        currentServerId: current?.id ?? null,
        initialRoute: getServerSwitcherTarget(target.slug),
        navigateInPlace: () => navigateToServerInPlace(target, getServerSwitcherTarget(target.slug), deps.navigate),
      });
      return;
    }
    case "open-route": {
      // The shell already checked the route against the shared prefixes; the
      // web checks again with the same function before navigating anywhere.
      const path = desktopRouteFromPath(command.path);
      if (!path) return;
      const slug = serverSlugOfPath(path);
      if (slug) {
        const { servers, current } = useServerStore.getState();
        const target = servers.find((s) => s.slug === slug);
        if (target) {
          switchOrNavigateServer({
            server: target,
            currentServerId: current?.id ?? null,
            route: path,
            navigateInPlace: () => {
              markMessageLinkHandOff(path);
              deps.navigate(path);
            },
          });
          return;
        }
      }
      // A message link handed over from a browser lands like a fresh load
      // (deep links: the shared "Message not found" state, thread checks).
      markMessageLinkHandOff(path);
      deps.navigate(path);
      return;
    }
    case "pause-notifications": {
      // The tray's Pause notifications ▸ (Windows / Linux): the account setting,
      // so every device of this user goes quiet, not just this one.
      const until = pausedUntilForMinutes(command.minutes, new Date());
      if (until) void useNotificationSettingsStore.getState().patchAccount({ pausedUntil: until.toISOString() });
      return;
    }
    case "open-this-device": {
      // The tray / Dock menu's Open This Device…, Help › Raft Computer
      // Troubleshooting…, a Computer notification: this machine's panel on
      // the current server (its computer page when it is one of them).
      const slug = useServerStore.getState().current?.slug;
      if (!slug) return;
      const { machineIds, hostname } = getLocalComputerSnapshot();
      const machineId = correlateSelfMachine(useMachineStore.getState().machines, { machineIds, hostname })?.id ?? null;
      const section = command.section === "troubleshoot" ? command.section : null;
      deps.navigate(thisDevicePath(slug, machineId, section));
      return;
    }
    case "object-window": {
      // About one object window (features/objectWindows), always sent to this, the main window's app: Window › Open
      // in Main Window, and View › Reload with that window focused (its object remounts; this page does not reload).
      if (typeof command.frameName !== "string") return;
      if (command.action === "open-in-main") openObjectWindowInMain(command.frameName);
      else if (command.action === "reload") reloadObjectWindow(command.frameName);
      return;
    }
    case "open-downloads":
      // View › Downloads (⌘⇧J / Ctrl+Shift+J) or the quit prompt's Wait for Downloads (#triage:#786).
      openDownloadsPanel();
      return;
    case "close-tab":
      // ⌘W / Ctrl+W in this page while the workspace tabs take the tab keys (workspace/shell/shellKeys.ts): the desktop
      // app kept it from its menu's Close Window and hands it back. Run as that key pressed where the focus is: a
      // lightbox or a dialog takes it first, then the front tab (the shell's "close-tab"); never the window.
      pressShortcutKey("close-tab");
      return;
    default:
      return;
  }
}

/**
 * Mount ONCE inside the router, for the app's whole life (HostIntegration): the
 * history tracker, the server list the host's Server menu names, and the one
 * subscription to the host's commands. Inert without a host bridge, except the
 * history tracker, which the top bar's own ‹ › read wherever a host asks for them.
 */
function useHostIntegration(): void {
  useHistoryTracker();
  const stepHistory = useHistoryStep();
  // useNavigate() changes identity on every location change; keep it in a ref
  // so the subscription registers once (a re-subscribe could replay nothing,
  // but it would churn the preload's listener set on every navigation).
  const navigate = useNavigate();
  const navigateRef = useRef<NavigateFunction>(navigate);
  navigateRef.current = navigate;
  const stepRef = useRef(stepHistory);
  stepRef.current = stepHistory;

  const servers = useServerStore((s) => s.servers);
  const currentId = useServerStore((s) => s.current?.id ?? null);
  const serverUnreadCounts = useServerStore((s) => s.serverUnreadCounts);
  const user = useAuthStore((s) => s.user);
  const accessToken = useAuthStore((s) => s.accessToken);

  useEffect(() => {
    getDesktopBridge()?.setServerList?.({ servers: servers.map((s) => ({ id: s.id, name: s.name })), currentId });
  }, [servers, currentId]);

  useEffect(() => {
    // Only the desktop shell's server views read this order (prewarm); a browser or flag-off shell writes nothing.
    if (currentId && getDesktopBridge()?.serverViews) recordServerViewVisit(currentId);
  }, [currentId]);

  useEffect(() => {
    const views = getDesktopBridge()?.serverViews;
    if (!views?.publishBootstrapSnapshot) return;
    if (!user || !accessToken) {
      if (views.serverId === null) views.publishBootstrapSnapshot(null);
      return;
    }
    const tokenSubject = accessTokenSubject(accessToken);
    if (
      !tokenSubject
      || user.id !== tokenSubject
      || !user.emailVerified
      || requiresAccountProfileSetup(user)
      || servers.length === 0
      || isAccessTokenExpired(accessToken, Date.now())
    ) {
      return;
    }
    views.publishBootstrapSnapshot({
      tokenSubject,
      user,
      servers,
      serverUnreadCounts,
      cachedAt: Date.now(),
    });
  }, [user, accessToken, servers, serverUnreadCounts]);

  const startupPrewarmedForUserRef = useRef<string | null>(null);
  const userId = user?.id ?? null;
  const userReadyForStartupPrewarm = Boolean(
    user
    && user.emailVerified
    && !requiresAccountProfileSetup(user)
    && currentId
    && servers.length > 1,
  );
  useEffect(() => {
    const views = getDesktopBridge()?.serverViews;
    if (!views || views.serverId !== null || !views.prewarm) return;
    if (!userId || !userReadyForStartupPrewarm) {
      if (!userId) startupPrewarmedForUserRef.current = null;
      return;
    }
    if (startupPrewarmedForUserRef.current === userId) return;
    startupPrewarmedForUserRef.current = userId;
    let cancelled = false;
    const timers: Array<ReturnType<typeof setTimeout>> = [];
    afterFirstScreen(() => {
      if (cancelled) return;
      const pickTargets = (): Server[] => {
        const state = useServerStore.getState();
        const activeId = state.current?.id ?? null;
        if (!activeId) return [];
        const targets: Server[] = [];
        const seen = new Set<string>([activeId]);
        for (const id of readServerViewMru()) {
          if (seen.has(id)) continue;
          const match = state.servers.find((s) => s.id === id);
          if (match) {
            targets.push(match);
            seen.add(id);
          }
          if (targets.length >= 2) return targets;
        }
        for (const server of state.servers) {
          if (seen.has(server.id)) continue;
          targets.push(server);
          seen.add(server.id);
          if (targets.length >= 2) break;
        }
        return targets;
      };
      const delays = [2_000, 4_500];
      delays.forEach((delayMs, index) => {
        const timer = setTimeout(() => {
          if (cancelled) return;
          const state = useServerStore.getState();
          const activeId = state.current?.id ?? null;
          const target = pickTargets()[index];
          if (target && activeId) {
            prewarmServerView(target, activeId, getServerSwitcherTarget(target.slug), "startup");
          }
        }, delayMs);
        timers.push(timer);
      });
    }, `server-view:startup-prewarm:${userId}`);
    return () => {
      cancelled = true;
      for (const timer of timers) clearTimeout(timer);
    };
  }, [userId, userReadyForStartupPrewarm]);

  useLayoutEffect(() => {
    const views = getDesktopBridge()?.serverViews;
    if (!views || views.serverId !== null) return;
    views.reportRootServer(currentId);
  }, [currentId]);

  useEffect(() => {
    const views = getDesktopBridge()?.serverViews;
    if (!views) return;
    return views.onNavigate((route) => {
      const path = desktopRouteFromPath(route);
      if (!path) return;
      markMessageLinkHandOff(path);
      const currentUrl = `${window.location.pathname}${window.location.search}${window.location.hash}`;
      if (currentUrl !== path) void navigateRef.current(path);
    });
  }, []);

  useEffect(() => {
    const bridge = getDesktopBridge();
    if (!bridge?.commands) return;
    const unsubscribe = bridge.commands.on((command) => executeHostCommand(command, {
      navigate: (to) => { void navigateRef.current(to); },
      stepHistory: (direction) => { stepRef.current(direction); },
      layerOpen: () => hasOpenLayer(document),
      onlySwitchThroughLayerOpen: () => onlySwitchServerThroughLayerOpen(document),
    }));
    return () => unsubscribe();
  }, []);
}

/** Renders nothing; see useHostIntegration. */
export function HostIntegration(): null {
  useHostIntegration();
  return null;
}
