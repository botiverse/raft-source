import { sidebarMoveToCustomSectionUpdate, sidebarMoveToPinnedUpdate } from "../../store/sidebarSections";
import type { SidebarCustomSection, SidebarPlacementState } from "../../store/sidebarSections";

/**
 * Where Create channel puts the new channel in the creator's sidebar (task
 * #589): its home section (Channels, or External for an external channel),
 * Pinned, or one of their own sections, as `custom:<section id>`. The values
 * are ChannelSectionSelect's, so the two selects read the same.
 */
export type NewChannelSidebarSection = "default" | "pinned" | `custom:${string}`;

export const NEW_CHANNEL_SIDEBAR_HOME: NewChannelSidebarSection = "default";
export const NEW_CHANNEL_SIDEBAR_PINNED: NewChannelSidebarSection = "pinned";
export const NEW_CHANNEL_SIDEBAR_CUSTOM_PREFIX = "custom:";

export function newChannelSidebarCustomSection(sectionId: string): NewChannelSidebarSection {
  return `${NEW_CHANNEL_SIDEBAR_CUSTOM_PREFIX}${sectionId}`;
}

/**
 * The sidebar-order write that puts a channel just created where the dialog
 * said, or null when it stays home (a new channel is home already) or the
 * chosen section was deleted meanwhile.
 */
export function newChannelSidebarPlacementUpdate(
  state: SidebarPlacementState & { customSections: readonly SidebarCustomSection[] },
  channelId: string,
  choice: NewChannelSidebarSection,
): SidebarPlacementState | null {
  const item = { kind: "channel" as const, id: channelId };
  const ref = { kind: "channel" as const, id: channelId };
  if (choice === NEW_CHANNEL_SIDEBAR_PINNED) return sidebarMoveToPinnedUpdate(state, item, ref);
  if (choice.startsWith(NEW_CHANNEL_SIDEBAR_CUSTOM_PREFIX)) {
    const sectionId = choice.slice(NEW_CHANNEL_SIDEBAR_CUSTOM_PREFIX.length);
    if (!state.customSections.some((section) => section.id === sectionId)) return null;
    return sidebarMoveToCustomSectionUpdate(state, item, sectionId, ref);
  }
  return null;
}
