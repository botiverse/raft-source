/**
 * How long the realtime socket has been down (reconnect admission,
 * #raft-botiverse-deployment:#304): api/socket.ts notes the transitions, and
 * the page's rereads ask it (browserRecoveryPolicy.ts
 * shouldRereadWithSocketDown). Its own module so a test that replaces
 * api/socket still reads null here (rereads as before).
 */
let notConnectedSince: number | null = null;

/** The socket connected: no longer down. */
export function noteSocketConnected(): void {
  notConnectedSince = null;
}

/**
 * The socket is not connected: it disconnected, or it is asked to connect
 * without being connected (a page load). Keeps the earliest time, so retries
 * and refused handshakes do not restart the count.
 */
export function noteSocketNotConnected(now = Date.now()): void {
  notConnectedSince ??= now;
}

/** Ms the socket has been down; null while connected or before it was ever asked to connect. */
export function socketDownForMs(now = Date.now()): number | null {
  return notConnectedSince === null ? null : Math.max(0, now - notConnectedSince);
}

export function __resetSocketDowntimeForTests(): void {
  notConnectedSince = null;
}
