import { useCallback } from "react";
import type { ExternalInviteEntry } from "../../../analytics/externalInvites";
import { useOpenAddComputer } from "../../../components/machine/localComputer/useOpenAddComputer";
import type { SidebarData } from "./useSidebarData";
import type { SidebarViewState } from "./useSidebarViewState";
import { trackSidebarAction } from "../../../analytics/entries";
import { NEW_CHANNEL_SIDEBAR_HOME, newChannelSidebarCustomSection } from "../../../components/channel/newChannelSidebarSection";

/* oxlint-disable react-hooks/exhaustive-deps -- the dependency arrays are the single Sidebar component's,
 * unchanged (#proj-frontend:#27). What the rule misses here are the useState setters and useRef objects
 * of earlier Sidebar hooks, which are stable across renders. */
/**
 * Openers of the create-channel and add-computer dialogs, from section
 * buttons and menus.
 */
export function useSidebarCreateActions(data: SidebarData, view: SidebarViewState) {
  const { setShowCreateChannel, setShowCreateJointChannel, customSections } = data;
  const { setSectionCtxMenu, sectionCtxMenu, canCreateJointChannel, gateExternalCreate, setOpenSortMenu, setSectionDialog } = view;

  const openCreateChannelDialog = useCallback(() => {
    setSectionCtxMenu(null);
    setShowCreateChannel(NEW_CHANNEL_SIDEBAR_HOME);
  }, []);

  // The External section's "+" and both menus' Create External Channel open
  // it with their entry (Nova's external_invite_opened); the Free plan's one
  // external channel taken: the upgrade dialog instead (gateExternalCreate).
  const openCreateJointChannel = useCallback((entry: ExternalInviteEntry) => {
    if (!canCreateJointChannel) return;
    setSectionCtxMenu(null);
    gateExternalCreate(() => setShowCreateJointChannel(entry));
  }, [canCreateJointChannel, gateExternalCreate]);
  // The External section's menu (sidebar_action_selected, as the Channels section menu's Create channel).
  const openCreateJointChannelDialog = useCallback(() => {
    trackSidebarAction("create_external_channel", "section_menu");
    openCreateJointChannel("sidebar_section_menu");
  }, [openCreateJointChannel]);
  const openCreateChannelFromSectionMenu = useCallback(() => {
    trackSidebarAction("create_channel", "section_menu");
    openCreateChannelDialog();
  }, [openCreateChannelDialog]);

  // Section-header action handlers. Stable references: raft-ui's
  // SidebarSectionControl is a component, not a DOM button.
  const openCreateChannelFromSectionButton = useCallback((event: React.MouseEvent) => {
    event.stopPropagation();
    trackSidebarAction("create_channel", "section_header");
    setOpenSortMenu(null);
    openCreateChannelDialog();
  }, [openCreateChannelDialog]);
  const openCreateJointChannelFromSectionButton = useCallback((event: React.MouseEvent) => {
    event.stopPropagation();
    trackSidebarAction("create_external_channel", "section_header");
    setOpenSortMenu(null);
    openCreateJointChannel("sidebar_section_button");
  }, [openCreateJointChannel]);
  // A custom section's + menu, its right-click menu and its empty line (task #589):
  // Add conversations… (the New section dialog's step 2, on its own) and Create
  // channel… (Create channel, placed in this section).
  const openAddToSection = useCallback((sectionId: string) => {
    const section = customSections.find((candidate) => candidate.id === sectionId);
    setSectionCtxMenu(null);
    if (!section) return;
    setSectionDialog({ mode: "add", sectionId, sectionName: section.name, initialKeys: [], standalone: true });
  }, [customSections]);
  const openCreateChannelInSection = useCallback((sectionId: string, surface: "section_header" | "section_menu") => {
    trackSidebarAction("create_channel", surface);
    setSectionCtxMenu(null);
    setShowCreateChannel(newChannelSidebarCustomSection(sectionId));
  }, []);
  // The same two from the custom section's right-click menu.
  const contextSectionId = sectionCtxMenu?.section.startsWith("custom:") ? sectionCtxMenu.section.slice("custom:".length) : null;
  const addToContextSection = useCallback(() => {
    if (contextSectionId) openAddToSection(contextSectionId);
  }, [contextSectionId, openAddToSection]);
  const createChannelInContextSection = useCallback(() => {
    if (contextSectionId) openCreateChannelInSection(contextSectionId, "section_menu");
  }, [contextSectionId, openCreateChannelInSection]);
  // Add Computer asks where the computer is first (useOpenAddComputer).
  const openAddMachineDialog = useOpenAddComputer();
  return {
    openCreateChannelDialog, openCreateJointChannelDialog, openCreateChannelFromSectionMenu, openCreateChannelFromSectionButton,
    openCreateJointChannelFromSectionButton, openAddMachineDialog, openAddToSection, openCreateChannelInSection,
    addToContextSection, createChannelInContextSection,
  };
}

export type SidebarCreateActions = ReturnType<typeof useSidebarCreateActions>;
