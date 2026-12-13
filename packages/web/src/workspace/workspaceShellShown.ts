import { create } from "zustand";

import type { ChannelPanel } from "./openObject";

/**
 * What the workspace tabs shell's own entries on the boot path need to know of it (#proj-workspace:#487), without
 * the flag (only the shell's entry reads it) or the shell's chunk:
 *
 * - `mounted`: the shell is mounted, so only with `workspace_tabs_v0` on (WorkspaceShell sets it from its chunk). An
 *   entry that exists only for the shell (Open as tab in the thread column's head) shows only then; with the flag off
 *   it is never set and the page is today's.
 * - `panels`: a channel's panels shown as tabs on screen (in front of their pane, the anchor on screen), by channel,
 *   published by the panel module itself (workspace/panelTab): the channel header's Tasks and Files show pressed
 *   while theirs is. The shell knows nothing of it.
 */
export interface WorkspaceShellShown {
  mounted: boolean;
  panels: Record<string, Partial<Record<ChannelPanel, true>>>;
}

export const useWorkspaceShellShown = create<WorkspaceShellShown>(() => ({ mounted: false, panels: {} }));

/** The shell's mount (WorkspaceShell): true while it is mounted. */
export function setWorkspaceShellMounted(mounted: boolean): void {
  useWorkspaceShellShown.setState(mounted ? { mounted } : { mounted, panels: {} });
}

/** A panel tab of `channelId` on screen, or not (its Provider, as TabState.visible follows). */
export function setWorkspacePanelShown(channelId: string, panel: ChannelPanel, shown: boolean): void {
  useWorkspaceShellShown.setState((s) => {
    const current = s.panels[channelId] ?? {};
    if ((current[panel] === true) === shown) return s;
    const next: Partial<Record<ChannelPanel, true>> = { ...current };
    if (shown) next[panel] = true;
    else delete next[panel];
    return { panels: { ...s.panels, [channelId]: next } };
  });
}

/** Whether `channelId`'s `panel` is on screen as a tab (the header button's pressed state with the shell on). */
export function useWorkspacePanelShown(channelId: string | null | undefined, panel: ChannelPanel): boolean {
  return useWorkspaceShellShown((s) => (channelId ? s.panels[channelId]?.[panel] === true : false));
}
