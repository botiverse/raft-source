import type { ImBridgeChannelProvider } from "@botiverse/raft-shared";
import type { ChannelImBridgeState } from "./useChannelImBridge";

// Channel settings' IM bridge row (ChannelImBridgeRow): what its read offers, and whether it draws anything at all.

/** What a channel's providers offer it: one to link now (or to fix first), or only IMs still to connect in Settings. */
export function channelImBridgeOffer(providers: readonly ImBridgeChannelProvider[]) {
  const offerable = providers.some((provider) => provider.usable || provider.unusableReason === "needs_attention" || provider.unusableReason === "unavailable");
  // §8-2: the server has an IM on, but none connected yet. A provider whose flag is off (`disabled`) is never named.
  const connectable = providers.filter((provider) => provider.unusableReason === "not_connected" || provider.unusableReason === "setting_up");
  return { offerable, connectable, noneConnected: !offerable && connectable.length > 0 };
}

/**
 * Whether the row draws anything for this read, so channel settings counts it as a row (and draws its section) only
 * then: a linked channel for everyone; for an owner or admin, a channel an IM can be offered for, a pointer to
 * Settings, or a read that failed. Nothing while it loads, and nothing for a member when the channel isn't linked.
 */
export function channelImBridgeRowShown(state: ChannelImBridgeState, canManageHint: boolean): boolean {
  if (state.kind === "loading") return false;
  if (state.kind === "failed") return canManageHint;
  const { channel } = state;
  if (channel.link) return true;
  if (!channel.canManage) return false;
  const offer = channelImBridgeOffer(channel.providers);
  return offer.offerable || offer.noneConnected;
}
