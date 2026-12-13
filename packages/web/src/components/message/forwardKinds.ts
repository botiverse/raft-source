import type { Channel } from "../../store/channelStore";
import type { ForwardSearchTarget } from "./forwardComposerModel";

/**
 * The kinds of destination the Forward picker filters by
 * (design/patterns/lists.md#an-agents-two-conversations): a private chat (a
 * DM with a person or an agent), a channel, a thread or a task's discussion,
 * an agent's Lounge. An empty filter shows them all.
 */
export type ForwardKind = "private" | "channel" | "conversation" | "lounge";

export const FORWARD_KINDS: readonly ForwardKind[] = ["private", "channel", "conversation", "lounge"];

/** A local destination's kind (Recent): a Lounge, a DM, or a channel of any type. */
export function channelForwardKind(channel: Channel): ForwardKind {
  if (channel.loungeAgentId) return "lounge";
  if (channel.type === "dm") return "private";
  if (channel.type === "thread") return "conversation";
  return "channel";
}

/** A search row's kind: a person or an agent (or a DM with one) is a private chat. */
export function searchTargetForwardKind(target: ForwardSearchTarget): ForwardKind {
  if (target.type === "thread" || target.type === "task") return "conversation";
  if (target.type === "channel") return "channel";
  return "private";
}

/** Whether a row of this kind shows under the filter (none chosen: every kind). */
export function forwardKindShown(kinds: readonly ForwardKind[], kind: ForwardKind): boolean {
  return kinds.length === 0 || kinds.includes(kind);
}
