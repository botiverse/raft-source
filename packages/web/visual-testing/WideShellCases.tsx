import { useMemo } from "react";
import { Route, Routes } from "react-router-dom";
import MainLayout from "../src/components/layout/MainLayout";
import { useServerStore } from "../src/store/serverStore";
import fixtureData from "../../visual-testing/shared/fixtureData.json";

// Wide-layout parity cases (mobile #proj-mobile:#195): the real MainLayout in a 1280x800
// window by touch (the manifest's `viewport.pointer: "coarse"`, captured at 2x), beside the
// Android wide lane (compose_wide_shell_visual on a 2560x1600 @ 320dpi display). The shell's
// server, sidebar and conversations are the shared fixture's `homeChannelList` + `wideShell`
// (fixtureData.json), primed by primeHomeChannelListStores and served again by the playwright
// stubs (wideShell.ts), which the shell refetches after mount.

const slug = fixtureData.server.slug;
const wide = fixtureData.wideShell;
const openTask = { open: `task:${wide.taskId}`, task: `${fixtureData.channels.design.id}:task:${wide.taskId}` };
const channelPath = `/s/${slug}/channel/${wide.channelId}`;

const WIDE_SHELL_ROUTES = {
  "screens.wide.activity-task": { path: `/s/${slug}/activity`, params: openTask },
  "screens.wide.channel": { path: channelPath },
  "screens.wide.channel-thread": { path: channelPath, params: { thread: `${wide.channelId}:${wide.threadRootId}` } },
  "screens.wide.settings": { path: `/s/${slug}/settings/appearance` },
  "screens.wide.tasks-task": { path: `/s/${slug}/tasks`, params: openTask },
  // The Chat sidebar's context menus over screens.wide.channel (the case's interactions open them).
  "screens.wide.sidebar.row-menu": { path: channelPath },
  "screens.wide.sidebar.row-menu.dark": { path: channelPath },
  "screens.wide.sidebar.row-menu.move-to-section": { path: channelPath },
  "screens.wide.sidebar.row-menu.move-to-section.dark": { path: channelPath },
  "screens.wide.sidebar.row-menu.notifications": { path: channelPath },
  "screens.wide.sidebar.row-menu.notifications.dark": { path: channelPath },
  "screens.wide.sidebar.section-menu": { path: channelPath },
  "screens.wide.sidebar.section-menu.dark": { path: channelPath },
  "screens.wide.sidebar.surface-menu": { path: channelPath },
  "screens.wide.sidebar.surface-menu.dark": { path: channelPath },
  // An Activity row's context menu (the case's interactions open it).
  "screens.wide.activity.row-menu": { path: `/s/${slug}/activity` },
  "screens.wide.activity.row-menu.dark": { path: `/s/${slug}/activity` },
} as const satisfies Record<string, { path: string; params?: Record<string, string> }>;

type WideShellCaseId = keyof typeof WIDE_SHELL_ROUTES;

export const WIDE_SHELL_CASE_IDS = Object.keys(WIDE_SHELL_ROUTES) as WideShellCaseId[];

export function isWideShellCase(caseId: string): caseId is WideShellCaseId {
  return Object.prototype.hasOwnProperty.call(WIDE_SHELL_ROUTES, caseId);
}

export function wideShellCaseRoute(caseId: WideShellCaseId): { path: string; params?: Record<string, string> } {
  return WIDE_SHELL_ROUTES[caseId];
}

// Pinned as the stubbed sidebar-order serves it (no pins): primeHomeChannelListStores pins the
// fixture's #announcements, and the shell's sidebar-order load, landing about a second in, used to
// unpin it, so every row below Pinned moved down mid-case. A menu opened in that second moved with
// its row away from the pointer, which then sat on another item; that closed the Notifications
// submenu on screens.wide.sidebar.row-menu.notifications before the capture.
function primeWideShell(primeShell: () => void) {
  primeShell();
  useServerStore.setState((state) => ({ sidebarOrder: { ...state.sidebarOrder, pinned: [] } }));
}

export function WideShellCase({ caseId, primeShell }: { caseId: WideShellCaseId; primeShell: () => void }) {
  useMemo(() => primeWideShell(primeShell), [primeShell]);
  if (window.location.pathname !== WIDE_SHELL_ROUTES[caseId].path) return null;
  return (
    <main className="h-dvh bg-layer-canvas p-0 font-display text-foreground">
      <div data-visual-case={caseId} className="flex h-full w-full flex-col overflow-hidden">
        <Routes>
          <Route path="/s/:serverSlug/*" element={<MainLayout />} />
        </Routes>
      </div>
    </main>
  );
}
