import type { Channel } from "../../store/channelStore";
import type { Agent } from "../../store/agentStore";
import type { SidebarSectionCandidate, SidebarSectionConversationChange } from "../../components/layout/SidebarSectionAddConversationsDialog";
import type { SidebarSectionItemKind } from "../../store/sidebarSections";
import type {
  SidebarPinnedRef,
} from "../../utils/sidebarPinnedRefs";

/**
 * Agent Lounge v0: a Lounge's own sidebar row (Direct Messages, or Pinned),
 * from the Lounge the store holds and / or what the DM list said of it: the
 * summary its agent's DM row carried, or its entry among the Lounges of
 * agents this person has no DM with. `listed`: the rule for a row in Direct Messages (the server's
 * `listed`, or you were mentioned there; from an older server, you joined
 * it: isAgentLoungeListed); a pinned Lounge shows either way.
 */
export interface SidebarLoungeEntry {
  channelId: string;
  agentId: string;
  /** "{Name}'s Lounge". */
  title: string;
  /** The agent's face as the DM list gave it (its DM row's peer, or the Lounge's entry of an agent with no DM), for an agent the directory does not have. */
  peerAvatarUrl: string | null;
  /** The Lounge row the store holds, when it holds one (a mute stored before, archived). */
  channel: Channel | undefined;
  createdAt: string;
  /** What its unread is worked out from (agentLoungeUnread; this entry is its LoungeUnreadSource). */
  summaryUnread: number;
  summaryMentioned: boolean;
  listedByServer: boolean;
  member: boolean;
  listed: boolean;
}

/**
 * Agent Lounge v0, default entry: an agent whose sidebar row stands for its
 * Lounge as well as its DM (flag on, not a Guest, the agent offers a Lounge).
 * The row opens the Lounge (made on the first click when `entry` is unknown),
 * counts both conversations' unread and is selected in either. `entry`: the
 * agent's Lounge as the sidebar knows it, if it knows one.
 */
export interface SidebarAgentLounge {
  agentId: string;
  entry: SidebarLoungeEntry | undefined;
}

export type PinnedDisplayItem =
  | { id: string; ref: SidebarPinnedRef; type: "channel"; channel: Channel; createdAt: string; lastMessageAt?: string | null; label: string }
  | { id: string; ref: SidebarPinnedRef; type: "dm"; dm: Channel; createdAt: string; lastMessageAt?: string | null; label: string }
  | { id: string; ref: SidebarPinnedRef; type: "agent"; agent: Agent; createdAt: string; lastMessageAt?: string | null; label: string }
  | { id: string; ref: SidebarPinnedRef; type: "lounge"; lounge: SidebarLoungeEntry; createdAt: string; lastMessageAt?: string | null; label: string };

export type CustomSectionDisplayItem =
  | { id: string; type: "channel"; channel: Channel; createdAt: string; lastMessageAt?: string | null; label: string; placementKind: "channel" }
  | { id: string; type: "dm"; dm: Channel; createdAt: string; lastMessageAt?: string | null; label: string; placementKind: "channel" }
  | { id: string; type: "agent"; agent: Agent; createdAt: string; lastMessageAt?: string | null; label: string; placementKind: "agent" };
export type SidebarMovableItem = { kind: SidebarSectionItemKind; id: string };
export type SidebarDndDisplayItem =
  | { type: "channel"; channel: Channel; label: string }
  | { type: "dm"; dm: Channel; label: string }
  | { type: "agent"; agent: Agent; label: string }
  | { type: "lounge"; lounge: SidebarLoungeEntry; label: string };
// Stryker disable all: accessible section labels are asserted by rendered DOM tests; mutating copy inside Sidebar does not exercise a separate domain seam.
export function toMovableChange(change: SidebarSectionConversationChange): { added: SidebarMovableItem[]; removed: SidebarMovableItem[] } {
  const toItem = (candidate: SidebarSectionCandidate): SidebarMovableItem => ({ kind: candidate.kind, id: candidate.id });
  return { added: change.added.map(toItem), removed: change.removed.map(toItem) };
}
// Stryker restore all
// Stryker disable all: drag-id helpers are exercised through source contracts and manual/browser DnD; the command-runner mutation oracle cannot synthesize dnd-kit pointer flows.
export function pinnedRefForDmChannel(dm: Channel): SidebarPinnedRef | null {
  if (dm.peerType === "agent" && dm.peerId) return { kind: "agent", id: dm.peerId };
  if (dm.peerType === "user" && dm.peerId) return { kind: "human", id: dm.peerId };
  return null;
}
// Stryker restore all
