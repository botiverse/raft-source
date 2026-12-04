import type { Channel } from "../../../store/channelStore";
import type { SidebarBulkMoveEntry } from "../../../store/sidebarSections";
import { isSidebarExternalSectionChannel } from "../../../components/layout/sidebarChannelVisibility";
import { hasSidebarPinnedRef } from "../../../utils/sidebarPinnedRefs";
import type { SidebarPinnedRef } from "../../../utils/sidebarPinnedRefs";
import { pinnedRefForDmChannel } from "../sidebarDisplayItems";
import type { SidebarAgentLounge, SidebarDndDisplayItem, SidebarLoungeEntry } from "../sidebarDisplayItems";

/** One conversation Mark as read clears for a row. */
export interface SidebarSelectionReadTarget {
  id: string;
  /** Its followed threads too (a channel you joined; an Agent Lounge, member of it or not), as the row menu's Mark all as read. */
  threads: boolean;
  /** An Agent Lounge: what its unread is worked out from, as its row and its menu read it (agentLoungeUnread). */
  lounge?: SidebarLoungeEntry;
}

/**
 * A ticked row as the bar's actions read it: how it moves (store/sidebarSections
 * `sidebarBulkMoveUpdate`), what Mark as read clears, and the channel Leave
 * would leave. Each is the row menu's own rule for that row, for many rows.
 */
export interface SidebarSelectionEntry extends SidebarBulkMoveEntry {
  label: string;
  readTargets: SidebarSelectionReadTarget[];
  /** The channel bulk Leave leaves; null for a row it leaves alone (`canBulkLeaveChannel`). */
  leaveChannel: Pick<Channel, "id" | "name"> | null;
}

export interface SidebarSelectionEntryContext {
  pinnedRefs: SidebarPinnedRef[];
  /** Agent id → its DM's channel id. */
  agentDmChannelId: Readonly<Record<string, string | undefined>>;
  /** The agents whose one row stands for their Lounge too (Agent Lounge v0). */
  agentLoungeByAgentId: ReadonlyMap<string, SidebarAgentLounge>;
}

/**
 * Bulk Leave covers the channels you can walk back into yourself: a public
 * channel you joined, not #all, not archived. A private channel is deleted with
 * its messages when its last member leaves (LeaveChannelConfirmDialog warns per
 * channel, from its roster) and, like an external one, needs someone else to
 * let you back in: those are left one at a time, from their own menu.
 */
export function canBulkLeaveChannel(channel: Pick<Channel, "type" | "joined" | "name" | "archivedAt" | "conversionJob" | "hasExternalRelation" | "bridge">): boolean {
  return channel.type === "channel"
    && channel.joined === true
    && channel.name !== "all"
    && !channel.archivedAt
    && !isSidebarExternalSectionChannel(channel);
}

/** The entry of the row `key` draws `item` for. */
export function sidebarSelectionEntry(key: string, item: SidebarDndDisplayItem, context: SidebarSelectionEntryContext): SidebarSelectionEntry {
  const loungeOf = (agentId: string | null | undefined) => (agentId ? context.agentLoungeByAgentId.get(agentId)?.entry : undefined);
  const plain = (id: string | undefined): SidebarSelectionReadTarget[] => (id ? [{ id, threads: false }] : []);
  // A Lounge is read with the threads followed there: they are what is unread in it.
  const loungeTarget = (lounge: SidebarLoungeEntry | undefined): SidebarSelectionReadTarget[] => (
    lounge ? [{ id: lounge.channelId, threads: true, lounge }] : []
  );
  switch (item.type) {
    case "channel": {
      const { channel } = item;
      return {
        key,
        label: channel.name,
        item: { kind: "channel", id: channel.id },
        ref: { kind: "channel", id: channel.id },
        readTargets: [{ id: channel.id, threads: channel.joined === true }],
        leaveChannel: canBulkLeaveChannel(channel) ? { id: channel.id, name: channel.name } : null,
      };
    }
    case "dm": {
      const { dm } = item;
      // The pin the old DM Pin switch wrote, which the sidebar never shows as Pinned.
      const stale: SidebarPinnedRef = { kind: "channel", id: dm.id };
      return {
        key,
        label: item.label,
        item: { kind: "channel", id: dm.id },
        ref: pinnedRefForDmChannel(dm),
        staleRef: hasSidebarPinnedRef(context.pinnedRefs, stale) ? stale : null,
        readTargets: [...plain(dm.id), ...loungeTarget(dm.peerType === "agent" ? loungeOf(dm.peerId) : undefined)],
        leaveChannel: null,
      };
    }
    case "agent": {
      const { agent } = item;
      return {
        key,
        label: item.label,
        item: { kind: "agent", id: agent.id },
        ref: { kind: "agent", id: agent.id },
        readTargets: [...plain(context.agentDmChannelId[agent.id]), ...loungeTarget(loungeOf(agent.id))],
        leaveChannel: null,
      };
    }
    case "lounge": {
      const { lounge } = item;
      return {
        key,
        label: item.label,
        // An Agent Lounge goes in Direct messages or Pinned, never a custom section.
        item: null,
        ref: { kind: "channel", id: lounge.channelId },
        readTargets: [
          ...loungeTarget(lounge),
          ...plain(context.agentLoungeByAgentId.has(lounge.agentId) ? context.agentDmChannelId[lounge.agentId] : undefined),
        ],
        leaveChannel: null,
      };
    }
  }
}
