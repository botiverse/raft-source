import { useCallback } from "react";

import { trackChannelTabSelected } from "../../analytics/entries";
import type { Channel } from "../../store/channelStore";
import type { ChannelSideCard } from "../../store/channelSideCardStore";
import { openObjectInShell } from "../../workspace/openObject";
import { useWorkspacePanelShown } from "../../workspace/workspaceShellShown";
import type { HeadToggleSurface } from "./useChannelHeadToggles";

type Toggle = (surface: HeadToggleSurface, compact: boolean) => void;

/**
 * The channel header's Tasks and Files with the workspace tabs shell (#proj-workspace:#487): tabs, one per channel
 * (workspace/panelTab). A press closes the panel's tab where it is in front and on screen, else opens it or brings it
 * to the front (openObjectInShell, routeOpen `toggle`); a card still open from before steps aside, so the panel is in
 * one place. The buttons show pressed while the tab is on screen. Without the shell (`workspace_tabs_v0` off, an
 * object window's header) the press is today's toggle and the open states are the cards'.
 */
export function useChannelPanelTabs({ channel, inWindow, tasksCardOpen, filesCardOpen, closeCard, toggleTasksCard, toggleFilesCard }: {
  channel: Channel | null;
  /** An object window's header: its cards are its own, never tabs. */
  inWindow: boolean;
  tasksCardOpen: boolean;
  filesCardOpen: boolean;
  closeCard: (card: ChannelSideCard) => void;
  toggleTasksCard: Toggle;
  toggleFilesCard: Toggle;
}): { tasksOpen: boolean; filesOpen: boolean; toggleTasks: Toggle; toggleFiles: Toggle } {
  const channelId = inWindow ? null : channel?.id ?? null;
  const tasksTab = useWorkspacePanelShown(channelId, "tasks");
  const filesTab = useWorkspacePanelShown(channelId, "files");
  const take = useCallback((card: ChannelSideCard, surface: HeadToggleSurface, compact: boolean, shown: boolean, cardOpen: boolean): boolean => {
    if (!channelId || !openObjectInShell({ kind: "panel", panel: card, channelId }, { from: "conversation", toggle: true })) return false;
    trackChannelTabSelected(card, surface, shown, compact);
    if (cardOpen) closeCard(card);
    return true;
  }, [channelId, closeCard]);
  const toggleTasks = useCallback<Toggle>((surface, compact) => {
    if (!take("tasks", surface, compact, tasksTab || tasksCardOpen, tasksCardOpen)) toggleTasksCard(surface, compact);
  }, [take, tasksCardOpen, tasksTab, toggleTasksCard]);
  const toggleFiles = useCallback<Toggle>((surface, compact) => {
    if (!take("files", surface, compact, filesTab || filesCardOpen, filesCardOpen)) toggleFilesCard(surface, compact);
  }, [filesCardOpen, filesTab, take, toggleFilesCard]);
  return { tasksOpen: tasksCardOpen || tasksTab, filesOpen: filesCardOpen || filesTab, toggleTasks, toggleFiles };
}
