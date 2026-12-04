/**
 * A read the client sends ahead of any open (the web's idle prefetch of
 * unread conversations, navigation/idleUnreadPrefetch.ts) says so in this
 * request header, value PREFETCH_REQUEST_IDLE. The server answers it as any
 * read but records nothing that stands for the person seeing the answer:
 * GET /api/messages/channel/:id records no `paywall_hit` for it
 * (routes/messages.ts). The open's own read carries no header.
 */
export const PREFETCH_REQUEST_HEADER = "X-Raft-Prefetch";
export const PREFETCH_REQUEST_IDLE = "idle";
