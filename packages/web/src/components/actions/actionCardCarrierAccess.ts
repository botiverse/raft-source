// Whether the viewer is outside an action card's carrier channel, the
// browser's reading of the membership half of the server's card gate
// (actionCardsService assertActionCardWritableByUser). Pure, apart from the
// card's other checks in useActionCardAccess (actionCardCommon).

import { isLoungeChannel } from "../../store/channelDomain";
import type { Channel } from "../../store/channelStore";

/**
 * Whether a card reads "Join {channel} to run this." (`actionCard.blocked.notMember`, `{channel}` the carrier's
 * channelDisplayName label: "Join #general to run this.") instead of offering its action: its carrier channel is
 * unknown to the store, or the viewer has not joined it. Never for a server owner or admin, who operate cards in any
 * channel they can read, nor in a DM.
 *
 * Never in an agent's Lounge either: a person is not a member of it and there is nothing to join; whoever may post
 * there operates its cards (the rule a reaction follows, canReactInChannel). One the viewer may only read is archived
 * or theirs as a Guest, which the card says before it gets here; a refusal for any other reason is the server's to
 * give, and the card shows it.
 */
export function isOutsideActionCardCarrier(
  carrierChannel: Pick<Channel, "type" | "joined" | "loungeAgentId"> | undefined,
  serverRole: string | undefined,
): boolean {
  if (!carrierChannel) return true;
  if (serverRole === "owner" || serverRole === "admin" || carrierChannel.type === "dm") return false;
  if (isLoungeChannel(carrierChannel)) return false;
  return carrierChannel.joined !== true;
}

/**
 * The card types a person may operate from a peer server's view of a joint channel (a card whose target server,
 * `metadata.sourceServerId`, is not the one being viewed). Only those that take no server capability and that this
 * client sends through the card's own routes (`/api/actions/:id/...`, which the server runs on the target server):
 * a question card's answer and close. Every other type stays read-only there, though the server may allow it: its
 * button opens one of Raft's own dialogs or routes (Create Channel, Create Agent, Add Members, the upgrade and seat
 * dialogs, a request's or an assistant's own route), which act on the server being viewed, or it needs what this
 * client only knows for the server being viewed (its Agents, its plan).
 */
export const PEER_VIEW_OPERABLE_ACTION_TYPES: ReadonlySet<string> = new Set(["question:ask"]);

/**
 * Whether the viewer could operate another server's card from this view, whatever its type: a member of the card's
 * target server who is not a Guest there (a Guest of the target answers no question card, and enters a joint channel
 * only through its bound host copy), on a carrier that is a joint channel the target server is an active side of (a
 * history copy, e.g. an agent migration's, is not, and stays read-only). The cross-server half of the server's gate
 * (actionCardsService assertActionCardWritableByUser: a person viewing a joint carrier from a peer server operates it
 * only as an eligible member of the target server's projection of that channel), less the card's type.
 */
export function isPeerServerCarrierEligible({ targetServerId, targetServerRole, carrierChannel }: {
  targetServerId: string | null | undefined;
  /** The viewer's role on the target server, from their own server list; null when not a member there. */
  targetServerRole: string | null | undefined;
  carrierChannel: Pick<Channel, "type" | "jointServers" | "jointPeerServerId" | "jointPeerStatus"> | undefined;
}): boolean {
  if (!targetServerId || !targetServerRole || targetServerRole === "guest") return false;
  if (carrierChannel?.type !== "joint") return false;
  return carrierChannel.jointServers?.some((server) => server.serverId === targetServerId && server.status === "active") === true
    || (carrierChannel.jointPeerServerId === targetServerId && carrierChannel.jointPeerStatus === "active");
}

/**
 * Whether a card for another server may be operated from this view: isPeerServerCarrierEligible, for a type in
 * PEER_VIEW_OPERABLE_ACTION_TYPES. Channel membership is judged after this, with the target server's role
 * (isOutsideActionCardCarrier): a joint channel's membership is one for every side of it, so this view's `joined`
 * is the target side's too.
 */
export function isActionCardOperableFromPeerServer({ actionType, ...peer }: {
  actionType: string;
} & Parameters<typeof isPeerServerCarrierEligible>[0]): boolean {
  return PEER_VIEW_OPERABLE_ACTION_TYPES.has(actionType) && isPeerServerCarrierEligible(peer);
}
