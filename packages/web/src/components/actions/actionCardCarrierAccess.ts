// Whether the viewer is outside an action card's carrier channel, the
// browser's reading of the membership half of the server's card gate
// (actionCardsService assertActionCardWritableByUser). Pure, apart from the
// card's other checks in useActionCardAccess (actionCardCommon).

import { isLoungeChannel } from "../../store/channelDomain";
import type { Channel } from "../../store/channelStore";

/**
 * Whether a card reads "Join #{channel} to run this." (`actionCard.blocked.notMember`) instead of offering its
 * action: its carrier channel is unknown to the store, or the viewer has not joined it. Never for a server owner or
 * admin, who operate cards in any channel they can read, nor in a DM.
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
