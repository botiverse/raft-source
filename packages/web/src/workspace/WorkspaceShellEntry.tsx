/**
 * The workspace tabs shell (`workspace_tabs_v0`, #proj-workspace:#479): beside
 * a conversation, the objects people work on open as tabs in panes. The rules
 * are raft-design's design/patterns/tabs-and-panes.md; what each kind of
 * object answers is the module contract, workspace/tabModule.ts.
 *
 * This file is the shell's whole presence in the first download: MainLayout
 * renders it in its row, right after RightPanel (the thread's column). With the flag off
 * it renders nothing, so the row's DOM is today's, and the shell's chunk is
 * never fetched (no background prefetch, unlike `lazyDeferred`: the chunk
 * carries the tab modules, which a person without the flag never needs).
 * With it on it renders the shell from its own chunk, loaded then
 * (docs/frontend/boot-bundle.md). Everything else lives in workspace/shell/,
 * in that chunk:
 *
 * - moduleList.ts registers the tab modules (page, Artifact, task, thread,
 *   file, and the channel's Tasks and Files panels). Only
 *   there: nothing on the boot path registers a module.
 * - tabsStore.ts holds the state: per person and server, per main anchor
 *   (anchorKey.ts: a channel, a DM, or another main route), its panes, each
 *   pane's tabs in order and its front tab, the focused pane, the closed tabs;
 *   kept on this device (refs, order, front; TabIds survive a reload).
 * - routeOpen.ts is openObject's router (`registerShellRouter`), registered
 *   while the shell is mounted: it opens a tab, one per object per anchor, or
 *   answers "legacy" and the kind's legacy opener opens it as today.
 * - WorkspaceShell.tsx mounts each tab's module Provider exactly once for
 *   the tab's life, at shell level in one list keyed by TabId (switching
 *   tabs, closing another tab or switching channels never mounts it again; a
 *   channel's tabs mount the first time it is visited). Inside each Provider a
 *   host (TabHost.tsx) runs the module's hooks, publishes what the tab bar
 *   shows, and renders the module's ToolRow and Content through portals into
 *   elements of the tab's own, which the tab's pane lays into its tool-row
 *   slot and body. A portal keeps the Provider's context; React events from
 *   the portaled content reach the host's focus handlers.
 * - ShellPane.tsx draws each pane with raft-ui's PaneRoot, TabBar, Tab and
 *   PaneBody (`@botiverse/raft-ui/wip`), and the tab's menu (Move to another
 *   pane, Split, Maximize, the closes). WorkspaceShell.tsx lays the panes out:
 *   up to 4 columns, each split top and bottom by a vertical PaneGrid.
 * - shellDrag.tsx: dragging a tab (raft-ui's drag sensors, PaneDropOverlay,
 *   TabBar's insertion line), and an object from a message to the same places
 *   (messageObjectSource.ts; what an element in a message opens is registered
 *   on the boot path, workspace/objectDragSource.ts); shellKeys.ts: the shell's keys, in the shortcut
 *   registry (the browser's tab keys only in the desktop app; ⌘↩ on both).
 * - escape.ts: each tab's Escape stack; the shell's keydown listener asks the
 *   focused pane's front tab's stack, then its own step (a maximized pane
 *   restores).
 *
 * Each of the shell's columns is a column of the row like the Tasks page's
 * task: rowPlan `WORKSPACE_SHELL_COLUMNS` (one key per place), planned by
 * ChannelSideArea while it shows (rowPlanStore `workspaceShellColumns`); a
 * maximized pane's column is the row's expanded region. In a narrow window
 * the columns give way by the row's steps, and at the last one a column merges
 * into the shell column left of it (rowPlan `workspaceShellHosts`); in a short
 * one the panes used longest ago fold to their tab bars; under 280px a pane's
 * tab bar is compact (squeeze.ts: presentation only, never stored).
 *
 * A `fixed` tab's iframe lives in the app's one fixed layer (FrameHostLayer)
 * and only FrameHost's limit unloads it; a native view is the desktop
 * browser's (tabModule.ts TabBackground).
 *
 * A phone never mounts it (the entry below): no tabs, today's full-screen opens. Not yet (later PRs): the New tab
 * page (+ and ⌘T); the pane beside a list; the channel details and a member's
 * details as tabs; tabs in the address.
 */
import { lazy, Suspense } from "react";

import { LazyChunkBoundary } from "../boot/lazyChunk";
import { useIsDesktopShell } from "../components/layout/ShellFrame";
import { useWorkspaceTabsOn } from "./workspaceTabsFlag";

// Loaded only when the flag is on and the entry renders; scripts/check-entry-chunk-structure.ts keeps it out of the
// first download (a named `loadX` loader).
const loadWorkspaceShell = () => import("./shell/WorkspaceShell");
const WorkspaceShell = lazy(() => loadWorkspaceShell().then((mod) => ({ default: mod.WorkspaceShell })));

export function WorkspaceShellEntry() {
  const on = useWorkspaceTabsOn();
  // A phone has no tabs (tabs-and-panes.md, Phone): under 768px, or a phone host's embed (useIsDesktopShell), the shell
  // is not mounted, so no router registers and every open is the kind's legacy opener: full screen, with Back. No
  // pane, tab bar, drag or tab key exists there either.
  const desktop = useIsDesktopShell();
  if (!on || !desktop) return null;
  // A chunk that fails to download leaves the shell out: no router registers, so every open is today's.
  return (
    <LazyChunkBoundary resetKey={0} failed={null}>
      <Suspense fallback={null}>
        <WorkspaceShell />
      </Suspense>
    </LazyChunkBoundary>
  );
}
