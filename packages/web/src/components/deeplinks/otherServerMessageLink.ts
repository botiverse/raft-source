import { useEffect, useState } from "react";
import type { ReactNode } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import api from "../../api/client";
import { useServerStore } from "../../store/serverStore";
import { isThreadMismatch, parseMessageLink } from "../../utils/messageLinkLanding";
import { buildMessagePath } from "../../utils/messagePath";
import { findJointTaskRefChannel } from "../../utils/refTarget";
import { parseThreadRefHandoff } from "../../utils/threadRefNavigation";
import type { Channel } from "../../store/channelStore";

interface MessageContextAnswer {
  channelId: string;
  /** The server the ids belong to; absent from servers older than it. */
  serverId?: string;
  targetMessageId?: string;
  canonicalTarget?: { kind: string; channelId: string; threadParentMessageId: string };
}

/**
 * Asks `others` one at a time (a reader has few servers) and returns the
 * first answer with the server to open it under: the one the answer names.
 * A signed-in person's message read takes its server from the message, not
 * the header (server `serverFromResource.ts`), so the server asked may answer
 * for a message that lives in another of the reader's servers: that one is
 * opened directly, with nothing more asked. An answer naming no server (an
 * older server) is the asked server's, as before; one naming a server not in
 * `others` can't be opened from here and counts as a miss, as does a failed ask.
 */
export async function askOtherServers<S extends { id: string }, A extends { serverId?: string }>(
  others: readonly S[],
  ask: (server: S) => Promise<A>,
  stillAsking: () => boolean,
): Promise<{ server: S; answer: A } | null> {
  for (const asked of others) {
    let answer: A;
    try {
      answer = await ask(asked);
    } catch {
      // Not readable from this server either (or it didn't answer): ask the next.
      if (!stillAsking()) return null;
      continue;
    }
    if (!stillAsking()) return null;
    const server = answer.serverId === undefined ? asked : others.find((other) => other.id === answer.serverId);
    if (server) return { server, answer };
  }
  return null;
}

/**
 * The history entry (location key and link) whose ask, in "all" mode, no
 * server answered. A signed-in non-member's link passes two gates at the same
 * entry (the public server page's, then ServerResolver's once that page finds
 * no public server): the second shows its page without asking again. Opening
 * the link anew is a new entry, so it is asked again.
 */
let unansweredEntry: string | null = null;

/**
 * A channel message link this server can't show: a joint channel the reader
 * takes part in only through another of their servers (a link copied by a
 * member of this server names this server's copy). Asks each other server
 * the reader belongs to whether it can show the message, the same way
 * MessageItem resolves a link from another server, and moves the link to
 * the server the first answer names (that server's copy of the channel,
 * with the thread): `askOtherServers`.
 *
 * `missing`: this server answered that the channel isn't there for the
 * reader. Returns true while the other servers are asked, so the caller
 * keeps its loading state instead of flashing "not found".
 *
 * `ask`: "others" (inside a server: the current one is the link's, so it is
 * not asked again), or "all" for a link to a server the reader isn't a member
 * of (none of theirs is the link's): `OtherServerMessageLinkGate`.
 */
export function useOtherServerMessageLink(channelId: string, missing: boolean, ask: "others" | "all" = "others"): boolean {
  const location = useLocation();
  const navigate = useNavigate();
  const target = parseMessageLink(location.pathname, location.search);
  // A link whose thread names another conversation stays rejected (MainLayout's landing block).
  const usable = target?.routeKind === "channel" && target.channelId === channelId && !isThreadMismatch(target);
  const linkMessageId = usable ? target.messageId : null;
  const threadParentMessageId = usable ? target.threadParentMessageId : null;
  // What to look up: the message, or for a thread-only link its parent.
  const lookupId = linkMessageId ?? threadParentMessageId;
  const hasOtherServers = useServerStore((s) => s.servers.some((server) => ask === "all" || server.id !== s.current?.id));
  const wanted = missing && lookupId && hasOtherServers ? `${channelId}\u0000${lookupId}` : null;
  // Asked already for this history entry (and no server answered): not again.
  const entry = ask === "all" && wanted ? `${location.key}\u0000${wanted}` : null;
  const askKey = entry !== null && entry === unansweredEntry ? null : wanted;
  const [askedKey, setAskedKey] = useState<string | null>(null);

  useEffect(() => {
    if (!askKey || !lookupId) return;
    const { current, servers, serverEpoch } = useServerStore.getState();
    const others = ask === "all" ? servers : servers.filter((server) => server.id !== current?.id);
    let cancelled = false;
    void (async () => {
      const found = await askOtherServers(
        others,
        async (server) => (await api.get<MessageContextAnswer>(`/messages/context/${encodeURIComponent(lookupId)}`, {
          params: { channelId },
          headers: { "X-Server-Id": server.id },
        })).data,
        () => !cancelled && useServerStore.getState().serverEpoch === serverEpoch,
      );
      if (found) {
        const { server, answer: data } = found;
        const thread = data.canonicalTarget?.kind === "thread" ? data.canonicalTarget : null;
        const localChannelId = thread ? thread.channelId : data.channelId;
        const localThreadParentId = thread ? thread.threadParentMessageId : threadParentMessageId;
        const base = `/s/${encodeURIComponent(server.slug)}`;
        navigate(
          linkMessageId
            ? buildMessagePath(base, localChannelId, data.targetMessageId ?? linkMessageId, { threadParentMessageId: localThreadParentId })
            : `${base}/channel/${encodeURIComponent(localChannelId)}?${new URLSearchParams({ thread: `${localChannelId}:${localThreadParentId}` }).toString()}`,
          { replace: true },
        );
        return;
      }
      if (cancelled) return;
      if (entry) unansweredEntry = entry;
      setAskedKey(askKey);
    })();
    return () => {
      cancelled = true;
    };
  }, [askKey, ask, entry, channelId, lookupId, linkMessageId, threadParentMessageId, navigate]);

  return askKey !== null && askedKey !== askKey;
}

/**
 * Another server's thread ref handoff (`/s/<host>?threadRefChannel=<host's
 * name>&threadRef=<short id>`, what a ref written on the host opens) for a
 * reader who isn't the host's member: the first of `servers` with a joint
 * channel the host names so (`findJointTaskRefChannel`), and the same handoff
 * under it, named by the reader's own name for the channel. The handoff then
 * resolves the thread in that server (MainLayout). DMs are never joint.
 * Null when no server has it or the URL is no channel thread handoff.
 */
export async function findOtherServerThreadRefHandoff<S extends { id: string; slug: string }>(
  servers: readonly S[],
  pathname: string,
  search: string,
  listChannels: (server: S) => Promise<Channel[]>,
  stillAsking: () => boolean,
): Promise<string | null> {
  const hostSlug = threadRefHandoffServerSlug(pathname);
  const intent = hostSlug ? parseThreadRefHandoff(hostSlug, search) : null;
  if (!hostSlug || !intent || intent.parentChannelType === "dm") return null;
  for (const server of servers) {
    if (server.slug === hostSlug) continue;
    let channels: Channel[];
    try {
      channels = await listChannels(server);
    } catch {
      if (!stillAsking()) return null;
      continue;
    }
    if (!stillAsking()) return null;
    const channel = findJointTaskRefChannel(channels, { channelName: intent.parentChannelName }, hostSlug);
    if (!channel) continue;
    const params = new URLSearchParams(search);
    params.set("threadRefChannel", channel.name);
    return `/s/${encodeURIComponent(server.slug)}?${params.toString()}`;
  }
  return null;
}

/** The server a bare `/s/<slug>` URL names, the only shape a thread ref handoff takes. */
function threadRefHandoffServerSlug(pathname: string): string | null {
  const match = /^\/s\/([^/]+)\/?$/.exec(pathname);
  if (!match) return null;
  try {
    return decodeURIComponent(match[1]);
  } catch {
    return null;
  }
}

/** The history entry whose thread ref handoff no server could take (as `unansweredEntry`). */
let unansweredThreadRefEntry: string | null = null;

/**
 * `findOtherServerThreadRefHandoff` for the URL being shown, asking all of
 * the reader's servers. Returns true while asking.
 */
function useOtherServerThreadRefLink(): boolean {
  const location = useLocation();
  const navigate = useNavigate();
  const { pathname, search } = location;
  const hostSlug = threadRefHandoffServerSlug(pathname);
  const intent = hostSlug ? parseThreadRefHandoff(hostSlug, search) : null;
  const hasServers = useServerStore((s) => s.servers.length > 0);
  const wanted = intent && intent.parentChannelType !== "dm" && hasServers
    ? `${location.key}\u0000${pathname}${search}`
    : null;
  const askKey = wanted !== null && wanted === unansweredThreadRefEntry ? null : wanted;
  const [askedKey, setAskedKey] = useState<string | null>(null);

  useEffect(() => {
    if (!askKey) return;
    const { servers, serverEpoch } = useServerStore.getState();
    let cancelled = false;
    void (async () => {
      const path = await findOtherServerThreadRefHandoff(
        servers,
        pathname,
        search,
        async (server) => (await api.get<Channel[]>("/channels", { headers: { "X-Server-Id": server.id } })).data,
        () => !cancelled && useServerStore.getState().serverEpoch === serverEpoch,
      );
      if (cancelled) return;
      if (path) {
        navigate(path, { replace: true });
        return;
      }
      unansweredThreadRefEntry = askKey;
      setAskedKey(askKey);
    })();
    return () => {
      cancelled = true;
    };
  }, [askKey, pathname, search, navigate]);

  return askKey !== null && askedKey !== askKey;
}

/**
 * A server's channel message link opened by someone who isn't that server's
 * member (address bar, new tab, an app or desktop deep link): before the
 * "not found" or public page, a joint channel they take part in through one
 * of their own servers opens there, the same way as inside a server
 * (`useOtherServerMessageLink`, asking all of their servers). Only a server
 * the reader is a member of, and only on its own answer (`askOtherServers`).
 * A host's thread ref handoff is moved the same way
 * (`findOtherServerThreadRefHandoff`, #triage:#799).
 * Shows `loading` while asking; `children` when nothing answers or the URL
 * isn't a channel message link or thread ref handoff.
 */
export function OtherServerMessageLinkGate({ loading, children }: { loading: ReactNode; children: ReactNode }) {
  const location = useLocation();
  const target = parseMessageLink(location.pathname, location.search);
  const channelId = target?.routeKind === "channel" ? target.channelId : null;
  const asking = useOtherServerMessageLink(channelId ?? "", channelId !== null, "all");
  const askingThreadRef = useOtherServerThreadRefLink();
  return asking || askingThreadRef ? loading : children;
}
