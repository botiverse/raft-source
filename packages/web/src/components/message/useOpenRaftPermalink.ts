import { useCallback, useRef } from "react";
import { useIntl } from "react-intl";
import { toast } from "@botiverse/raft-ui";
import { reportMessageNotFound } from "../../utils/messageNotFoundTrace";
import { parseRaftPermalink } from "@botiverse/raft-shared";
import type { ParsedRaftPermalink } from "@botiverse/raft-shared";
import api from "../../api/client";
import { useAppNavigate } from "../../hooks/useAppNavigate";
import { useRaftPermalinkHostnames } from "../../store/raftAppHosts";
import { useServerStore } from "../../store/serverStore";
import { resolveMessageLinkIds } from "../../store/threadLinkIds";
import type { LinkLookupFailure } from "../../store/threadLinkIds";
import type { OpenThreadRequest } from "../../store/threadStore";

interface PermalinkContextAnswer {
  channelId: string;
  targetMessageId: string;
  /** The server the ids belong to; absent from servers older than it. */
  serverId?: string;
  canonicalTarget?: { kind: string; channelId: string; threadParentMessageId: string };
}

/**
 * A link naming another server, moved onto `current`'s copy of it from the
 * current server's `/messages/context` answer (the endpoint authorizes the
 * local projection and returns its canonical navigation target, including
 * reply-to-thread projection). A person's message read takes its server from
 * the message, not the header (server `serverFromResource.ts`), so an answer
 * may be for another of their servers: one naming a server other than
 * `current` gives null (not this server's). No `serverId` (an older server):
 * the server asked, `current`.
 */
export function localPermalinkTarget(
  permalink: ParsedRaftPermalink,
  data: PermalinkContextAnswer,
  current: { id: string | undefined; slug: string },
): ParsedRaftPermalink | null {
  if (data.serverId !== undefined && data.serverId !== current.id) return null;
  const target = data.canonicalTarget;
  return {
    ...permalink,
    serverSlug: current.slug,
    channelId: target?.kind === "thread" ? target.channelId : data.channelId,
    messageId: data.targetMessageId ?? permalink.messageId,
    threadParentMessageId: target?.kind === "thread" ? target.threadParentMessageId : permalink.threadParentMessageId,
  };
}

/**
 * Opening a Raft message permalink from a text the message renderer draws
 * (PermalinkReferenceChip): in place on this server (a joint link from
 * another server through this server's projection of it), else in a new tab.
 */
export function useOpenRaftPermalink(
  localChannelId?: string | null,
  onOpenLocalThread?: ((request: OpenThreadRequest) => void) | null,
): (href: string) => Promise<void> {
  const { formatMessage } = useIntl();
  // Read at click time, so a locale switch doesn't make a new handler.
  const formatMessageRef = useRef(formatMessage);
  formatMessageRef.current = formatMessage;
  const nav = useAppNavigate();
  const permalinkHostnames = useRaftPermalinkHostnames();
  const serverSlug = useServerStore((s) => s.current?.slug);
  return useCallback(async (href: string) => {
    let permalink = parseRaftPermalink(href, permalinkHostnames);
    if (!permalink) {
      window.open(href, "_blank", "noopener,noreferrer");
      return;
    }

    if (serverSlug && permalink.serverSlug !== serverSlug && permalink.routeKind === "channel") {
      const { serverEpoch, current } = useServerStore.getState();
      try {
        const { data } = await api.get<PermalinkContextAnswer>(`/messages/context/${encodeURIComponent(permalink.messageId)}`, {
          params: { channelId: permalink.channelId },
          headers: { "X-Server-Id": current?.id },
        });
        if (useServerStore.getState().serverEpoch !== serverEpoch) return;
        // Another server's message (a person in both servers): the link keeps
        // its original destination, as when nothing local answers.
        permalink = localPermalinkTarget(permalink, data, { id: current?.id, slug: serverSlug }) ?? permalink;
      } catch (error) {
        if (useServerStore.getState().serverEpoch !== serverEpoch) return;
        const status = (error as { response?: { status?: number } }).response?.status;
        // refusal-ok: status only: the neutral 404 is "not found for you"; anything else "can't resolve now".
        if (status !== 404) {
          toast.error(formatMessageRef.current({ id: "message.messageItem.linkResolutionUnavailable" }));
          return;
        }
        // No readable local projection exists. An unrelated workspace link
        // keeps its original destination, whose own access checks still apply.
      }
    }

    if (serverSlug && permalink.serverSlug === serverSlug) {
      // A link may name its message, its thread parent or (cut short) its
      // channel by a short id; the routes it opens take UUIDs only (#503).
      const { serverEpoch } = useServerStore.getState();
      const failure: LinkLookupFailure = {};
      const resolved = await resolveMessageLinkIds(permalink, failure);
      if (useServerStore.getState().serverEpoch !== serverEpoch) return;
      if (typeof resolved === "string") {
        if (resolved !== "transient") {
          // This link's own lookup failure (status, code, trace id); none when it never asked or got an answer without ids.
          reportMessageNotFound({ surface: "permalink", messageId: permalink.messageId, shown: true, trigger: "user_link", ...(failure.error !== undefined ? { error: failure.error } : {}) });
        }
        toast.error(formatMessageRef.current({
          id: resolved === "transient"
            ? "message.messageItem.linkResolutionUnavailable"
            : permalink.threadParentMessageId ? "message.messageItem.threadUnavailable" : "messageLink.unavailable.title",
        }));
        return;
      }
      permalink = resolved;
      if (permalink.threadParentMessageId) {
        if (localChannelId && onOpenLocalThread && permalink.channelId === localChannelId) {
          onOpenLocalThread({
            parentChannelId: permalink.channelId,
            parentMessageId: permalink.threadParentMessageId,
            focusedMessageId: permalink.messageId,
          });
          return;
        }
        nav.toThreadMessage(
          permalink.channelId,
          permalink.threadParentMessageId,
          permalink.messageId,
          permalink.routeKind,
        );
      } else if (permalink.routeKind === "dm") {
        nav.toDmMessage(permalink.channelId, permalink.messageId);
      } else {
        nav.toMessage(permalink.channelId, permalink.messageId);
      }
      return;
    }

    window.open(href, "_blank", "noopener,noreferrer");
  }, [localChannelId, nav, onOpenLocalThread, permalinkHostnames, serverSlug]);
}
