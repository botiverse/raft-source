import { useEffect, useLayoutEffect } from "react";
import { useLocation } from "react-router-dom";
import { create } from "zustand";

/**
 * A request to open a channel's details, for the channelDetails panel opener
 * (legacyOpeners/panelOpener). The details' open state is ChatPanel's own
 * (`overflowOpen`), so the opener cannot open them itself: it navigates to
 * the channel and then leaves this request, and the ChatPanel showing that
 * channel on the page the navigation landed on opens its details the way its
 * own button does, once, and clears it.
 *
 * - `nonce` tells two requests for the same channel apart.
 * - `locationKey`: the history entry the navigation landed on, null until it
 *   has (the router commits the address in a transition, after the opener
 *   returns). Only a panel on that entry takes the request: not the panel
 *   still showing the channel on the page being left (an Inbox or Search
 *   slot), nor one on a later visit when no panel took it there (access lost,
 *   a redirect). The request is dropped once the address moves on, a
 *   `replace` on the landing page before its panel mounts included: then the
 *   details stay closed.
 */
export type ChannelDetailsRequest = { channelId: string; nonce: number; locationKey: string | null };

let lastNonce = 0;

export const useChannelDetailsRequestStore = create<{ request: ChannelDetailsRequest | null }>(() => ({ request: null }));

/** Asks the ChatPanel showing `channelId`, once the navigation just started lands, to open its details; replaces any request not yet taken. */
export function requestChannelDetails(channelId: string): void {
  lastNonce += 1;
  useChannelDetailsRequestStore.setState({ request: { channelId, nonce: lastNonce, locationKey: null } });
}

/**
 * The signed-in app's side (MainLayout, through useShellLegacyOpeners): the
 * first address after a request is the navigation's own, so it is tied to
 * that entry; any later address drops it. A layout effect: tied before any
 * panel's passive effect looks at it.
 */
export function useChannelDetailsRequestLocation(): void {
  const { key } = useLocation();
  useLayoutEffect(() => {
    const { request } = useChannelDetailsRequestStore.getState();
    if (!request) return;
    if (request.locationKey === null) useChannelDetailsRequestStore.setState({ request: { ...request, locationKey: key } });
    else if (request.locationKey !== key) useChannelDetailsRequestStore.setState({ request: null });
  }, [key]);
}

/**
 * ChatPanel's side: runs `open` (its openOverflow) for a request naming the
 * channel it shows on the entry the request is tied to, once per request,
 * and clears it. `enabled`: the panel that has the details to open (the main
 * window's, with its header); others leave the request alone.
 */
export function useChannelDetailsRequest(channelId: string | null, enabled: boolean, open: () => void): void {
  const request = useChannelDetailsRequestStore((s) => s.request);
  const { key } = useLocation();
  useEffect(() => {
    if (!enabled || !request || request.channelId !== channelId || request.locationKey !== key) return;
    // Taken already (two panels in one commit, Strict Mode's re-run): not again.
    if (useChannelDetailsRequestStore.getState().request?.nonce !== request.nonce) return;
    useChannelDetailsRequestStore.setState({ request: null });
    open();
  }, [channelId, enabled, key, open, request]);
}
