import { useEffect } from "react";
import type { Socket } from "socket.io-client";

/**
 * Keeps this connection in a channel's socket room while the caller is
 * mounted with that id: a room the server does not put this person in by
 * membership (a thread's parent channel for someone reading the thread, an
 * agent's Lounge for whoever has it open). The server checks the person may
 * read the channel and refuses otherwise (`join:channel`).
 *
 * Asked again on every connect, and of a socket made in place of this one
 * (the layout makes a new one as it starts): a new connection is in no
 * on-demand room. Never left here: the room may be this person's by
 * membership, or still wanted by another surface showing the same channel,
 * and rooms are not counted. It is gone with the connection, and a caller no
 * longer mounted does not ask for it again.
 *
 * The socket module is loaded when the room is first wanted, as the store's
 * joinRealtimeChannel loads it: a module that only names this hook (the
 * Lounge's helpers) does not load the socket, and the session with it.
 */
export function useChannelRoom(channelId: string | null | undefined): void {
  useEffect(() => {
    if (!channelId) return;
    let socket: Socket | null = null;
    let stopFollowing: (() => void) | null = null;
    let unmounted = false;
    const join = () => socket?.emit("join:channel", channelId);
    const attach = (next: Socket) => {
      socket?.off("connect", join);
      socket = next;
      join();
      next.on("connect", join);
    };
    void import("../api/socket")
      .then(({ getSocket, onSocketCreated }) => {
        if (unmounted) return;
        attach(getSocket());
        stopFollowing = onSocketCreated(attach);
      })
      .catch((err) => {
        console.error("Failed to join socket channel:", err);
      });
    return () => {
      unmounted = true;
      stopFollowing?.();
      socket?.off("connect", join);
    };
  }, [channelId]);
}
