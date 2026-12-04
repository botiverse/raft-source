/**
 * The server that listed each channel id (channelStore's channel, DM and
 * ensureChannel answers, on the server the request named). A channel is
 * readable on its own server only (the server refuses another server's id
 * with the neutral 404), and never moves, so the memo outlives a switch.
 *
 * A read about one channel goes to that channel's server (channelAccessLoss
 * startChannelRead, checkChannelAccess; cs29): the API client otherwise names
 * the server current when the request leaves, and a read of the previous
 * server's channel sent just after a switch got that 404, which marked the
 * channel "You're no longer in this channel" for the rest of the session.
 */
const channelServers = new Map<string, string>();

export function rememberChannelServer(channelId: string, serverId: string): void {
  channelServers.set(channelId, serverId);
}

/** The server that listed `channelId`, or null when no list has shown it (a thread, a lounge, before the first list). */
export function channelServerOf(channelId: string | null | undefined): string | null {
  return channelId ? channelServers.get(channelId) ?? null : null;
}

/** Tests only. */
export function resetChannelServerMemoForTests(): void {
  channelServers.clear();
}
